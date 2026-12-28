// Chat store (Pinia): conversations, messages, streaming, model cascade.
//
// responsibilities:
//  - conversation lifecycle (create / switch / delete)
//  - conversation trees (Sync V2): `nodes` holds EVERY message of the
//    active conversation, `messages` is the SHOWN PATH cut out of it — a
//    regenerate or an edit adds a sibling, nothing is deleted
//  - sending messages + SSE streaming with stop / regenerate / edit-resend
//  - model selection cascade: changing the model in a conversation
//    also updates that conversation's project-level default
//  - project switching: switchProject() opens a fresh
//    conversation in the target project (the projects store owns the
//    list and which project is active)
//  - confidential chats: NOT persisted at all, not listed in the
//    menu. Leaving one is a UI decision, never silent (bars v2): the user
//    saves it (saveConversation → it becomes a regular conversation of the
//    current project) or explicitly discards it (discardConfidential)
//  - title generation after the first answer
//
// Persistence rules:
//  - every DB write is skipped when conversation.confidential;
//  - a conversation row is written only once it has its FIRST message
//    (contentIds tracks that): clicking "new conversation" a dozen times
//    without typing leaves the menu and the database unchanged.

import { toRaw } from 'vue'

import { defineStore } from 'pinia'
import { db, uid, recordTombstone, type ConversationRow, type MessageRow } from '../lib/db.ts'
import { generateTitle, HttpError, shouldDemoteTools, streamChatWithTools, toWireHistory, type ChatMessage, type HistoryTurn } from '../lib/chat.ts'
import { confidentialToolDefinitions, describeToolCall, executeToolCall, isWriteTool, toolActivity, toolDefinitions, type ToolContext } from '../lib/tools.ts'
import { buildBaseUrl, listModels, type ModelInfo } from '../lib/llm.ts'
import { compactionDue, contextReserve, estimateTokens, modelContextLength } from '../lib/compaction/context.ts'
import { buildTranscript, compactionBoundary } from '../lib/compaction/transcript.ts'
import { buildTree, deepestCheckpoint, defaultPath, extendToLeaf, pathTo, siblings, withLegacyEdges, type Tree } from '../lib/tree.ts'
import { runCompressor } from '../lib/compaction/run.ts'
import { useSettingsStore } from './settings.ts'
import { useProjectsStore } from './projects.ts'

/** IndexedDB's structuredClone refuses Vue proxies, and toRaw is only
 * shallow: toolActivity marks were built by reading through a reactive
 * proxy, so the ELEMENTS of the raw array are still proxies (DataCloneError
 * on any turn with ≥2 tool calls). Unwrap recursively — same fields,
 * same values, cloneable. */
function plainDeep<T>(v: T): T {
  const raw = toRaw(v)
  if (raw === null || typeof raw !== 'object') return raw as T
  if (Array.isArray(raw)) return raw.map(plainDeep) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(raw)) out[k] = plainDeep(val)
  return out as T
}

/** one mark per tool the assistant ran this turn. `at` is the offset
 * into the message content at call time, so the UI can render the mention
 * in the text where the call ran (-1 = position unknown, render at top). */
export interface ToolMark {
  label: string
  at: number
  /** What the call was and what it did, so the line says it in words
   *  and can link the wiki entry it touched. Old persisted rows have none
   *  of these and stay valid — they show the stored label alone. */
  name?: string
  callId?: string
  done?: boolean
  detail?: string
  entryId?: string
  /** the sources of a web search call (plain data, persisted
   *  with the answer; http(s) only). */
  links?: { title: string; url: string }[]
}

/** Legacy rows have no persisted marks: derive the labels from the trace
 *  (the position is lost — they render at the top of the message, as
 *  before). */
function marksFromTrace(trace?: ChatMessage[]): ToolMark[] | undefined {
  // The trace holds each call and its result, so a derived mark says
  // what was done (done label, details, link) like a live one.
  const results = new Map<string, string>()
  for (const m of trace ?? []) if (m.role === 'tool' && m.tool_call_id) results.set(m.tool_call_id, typeof m.content === 'string' ? m.content : '')
  const marks: ToolMark[] = (trace ?? [])
    .flatMap((m) => m.tool_calls ?? [])
    .map((c) => {
      const call = { id: c.id, name: c.function.name, arguments: c.function.arguments }
      const result = results.get(c.id)
      return {
        label: toolActivity(c.function.name),
        at: -1,
        name: c.function.name,
        callId: c.id,
        done: true,
        ...(result === undefined ? {} : describeToolCall(call, result)),
      }
    })
  return marks.length ? marks : undefined
}

/** Did this trace run a tool that may have written? A write tool
 *  is the reason a new version must inherit the trace instead of running it
 *  again (two notes). An unknown name counts as write (see isWriteTool). */
function traceHasWrite(trace?: ChatMessage[]): boolean {
  return (trace ?? []).some((m) => (m.tool_calls ?? []).some((c) => isWriteTool(c.function.name)))
}

/** A message as the UI sees it (adds an id, streaming flag, sync identity). */
export interface UiMessage {
  id: string
  /** sync identity — the ONLY address used to update/delete the
   *  row (seq is renumbered by sync and goes stale in memory). Equals
   *  `id` for messages created this session; rows loaded from the DB
   *  keep their stored mid (their `id` is `String(seq)`). */
  mid?: string
  /** The mid of the PARENT message — the tree edge, `null` on
   *  the root of a branch. Set on every message, placeholders included (the
   *  answer's parent is its question), and written on the row. */
  parentMid?: string | null
  role: 'user' | 'assistant'
  content: string
  /** the user turn's image attachments — data URLs, verbatim, re-sent in
   *  every later request (toWireHistory turns them into image_url parts).
   *  User messages only. */
  images?: string[]
  /** persisted creation time — the wire history stamps user turns
   *  from it at serialization only. Must equal the stored row's. */
  createdAt?: number
  model?: string
  streaming?: boolean
  /** The model's reasoning ("thinking") text, when it emitted any. */
  reasoning?: string
  /** the tools the assistant ran this turn, with their position in the
   *  text (see ToolMark). */
  toolActivity?: ToolMark[]
  /** the tool round-trip of this turn, in wire shape — replayed
   *  verbatim in every later request, and persisted with the answer. */
  toolTrace?: ChatMessage[]
  /** A request failed. The text lives here, never in `content`, so
   *  it is not persisted and never goes back into the history. */
  error?: string
  /** what the failure was, for the error block's title and hint.
   *  UI-only — never written to the database row. */
  errorKind?: 'unreachable' | 'refused' | 'other'
  /** the user stopped the answer (stop button) — an outcome, not an
   *  error. persisted on the assistant row (and the saved
   *  confidential rows), so the "Answer stopped." line survives a
   *  reload; a complete answer carries no mark. */
  stopped?: boolean
}

/** The tree's read of a message: rows loaded from the DB and messages this
 *  session creates all carry a mid, a parentMid and a createdAt (UiMessage
 *  keeps them optional, the tree cannot work without them). Same objects,
 *  only a narrower type — nothing is copied. */
type TreeMessage = UiMessage & { mid: string; parentMid: string | null; createdAt: number }

/** A stored row as the UI sees it. Shared by setActive and by the sync
 *  refresh (lib/sync/refresh-v2.ts), so a message looks the same wherever
 *  it came from — one mapping, no drift between the two. */
function rowToUi(r: MessageRow): UiMessage {
  return {
    id: String(r.seq),
    mid: r.mid,
    role: r.role,
    content: r.content,
    images: r.images,
    createdAt: r.createdAt,
    model: r.model,
    reasoning: r.reasoning,
    toolActivity: r.toolActivity ?? marksFromTrace(r.toolTrace),
    toolTrace: r.toolTrace,
    stopped: r.stopped,
    parentMid: r.parentMid,
    // A failed answer keeps its error block after a reload.
    error: r.error,
    errorKind: r.errorKind,
  }
}

/** Index of the last assistant message, -1 when there is none: the default
 *  regenerate target, as before the tree. */
function lastAssistantIndex(messages: UiMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'assistant') return i
  return -1
}

export const useChatStore = defineStore('chat', {
  state: () => ({
    loaded: false,
    /** All conversations of the session, newest first (plus, at most, the
     *  active one when it is confidential — the only in-memory kind). */
    conversations: [] as ConversationRow[],
    activeId: null as string | null,
    /** Messages of the active conversation. */
    messages: [] as UiMessage[],
    /** EVERY message of the active conversation, shown or not.
     *  `messages` is the shown PATH cut out of it — the same OBJECTS, never
     *  copies (the streaming placeholder must be the one the UI renders).
     *  Feeds the `tree` getter, so a version stays reachable while another
     *  is shown. */
    nodes: [] as UiMessage[],
    /** Composer drafts keyed by conversation id. In memory only, never
     *  persisted — the component unmounts (wiki, settings) but the draft
     *  must survive it, so it lives here, not in the view. */
    drafts: {} as Record<string, string>,
    isStreaming: false,
    /** compaction in flight or failed for one conversation. In-memory
     *  (a reload clears it; a due compaction simply re-triggers at the
     *  next turn end). `failed` = 3 attempts failed: the UI raises a
     *  modal with Skip / Retry. `leafMid`: the message the failed
     *  path ends on — Retry compresses the SAME path, and a conversation
     *  has several. */
    compression: null as { convId: string; status: 'running' | 'failed'; leafMid?: string } | null,
    /** how many turns demoted because the endpoint 4xx'd on `tools`
     *  (chat works without them; the chat shows a dismissible notice and
     *  re-shows it on the next demotion). In-memory on purpose: an
     *  endpoint can grow tool support at any time, so no flag survives a
     *  reload. */
    toolsOffCount: 0,
    /**
     * Models from the endpoint's /models, kept as full ModelInfo so UIs
     * can show the friendly `name` when the endpoint exposes one.
     * (Empty list => the picker falls back to a free-text id.)
     */
    models: [] as ModelInfo[],
    abort: null as AbortController | null,
    /**
     * Ids of the conversations that have (at least once) a message.
     * In-memory only, rebuilt from the DB on init: a persisted row
     * implies content, and content is never fully removed (there is no
     * message deletion in the UI). This set decides when a conversation
     * gets its DB row and when it shows up in the sidebar.
     */
    contentIds: new Set<string>(),
    /** The ids tombstoned THIS session (deleted directly, or in a
     *  project bulk-delete). An in-flight turn of such a conversation must
     *  not write to it in its finally (assistant message, title, compact):
     *  those puts would resurrect the row next to its own tombstone, and
     *  the next sync would push live + tombstone for the same id. */
    deleted: new Set<string>(),
    /** A sync patch that arrived DURING a stream of this
     *  conversation — the rows to add, waited for. Applied by
     *  flushSyncPatch() at the stream end; a switch drops it (the next
     *  opening reads the database anyway). */
    syncPatch: null as { convId: string; added: UiMessage[] } | null,
  }),

  getters: {
    activeConversation(state): ConversationRow | null {
      return state.conversations.find((c) => c.id === state.activeId) ?? null
    },
    /**
     * Conversations shown in the sidebar: only ones with content, of
     * the ACTIVE PROJECT. Confidential conversations never appear
     * here at all: they are session-only and discarded the moment the
     * user leaves them.
     */
    visibleConversations(state): ConversationRow[] {
      const pid = useProjectsStore().activeId
      return state.conversations.filter(
        (c) => c.projectId === pid && state.contentIds.has(c.id),
      )
    },
    /** The conversation's tree, over ALL of its messages
     *  (`nodes`) — rebuilt when a message is added, which is cheap. */
    tree(state): Tree<TreeMessage> {
      return buildTree(state.nodes as unknown as TreeMessage[])
    },
    /** A compression is in flight on the ACTIVE conversation — a
     *  send, edit-resend or regenerate now would race the compressor for
     *  the same history. Other conversations are never blocked. */
    compressingActive(state): boolean {
      const c = state.compression
      return c?.status === 'running' && c.convId === state.activeId
    },
    /** The checkpoint of the SHOWN path — the text the wire
     *  leads with and the chip renders. Another branch's checkpoint is not
     *  on this path, so it is simply null here (never deleted). */
    shownCheckpoint(state): { anchor: string; text: string; atMid: string } | null {
      const cps = state.conversations.find((c) => c.id === state.activeId)?.checkpoints ?? {}
      const anchor = deepestCheckpoint(state.messages as unknown as TreeMessage[], cps)
      if (!anchor) return null
      const cp = cps[anchor]
      return cp ? { anchor, text: cp.text, atMid: cp.atMid } : null
    },
  },

  actions: {
    /** Load projects (root is seeded there) and all conversations.
     *  Called on boot. The app has no home screen: it always opens ON a
     *  fresh conversation (in the root project). */
    async init(): Promise<void> {
      await useProjectsStore().init()
      const rows = await db.conversations.orderBy('updatedAt').reverse().toArray()
      this.conversations = rows
      // Every persisted row has content (see the contentIds note).
      this.contentIds = new Set(rows.map((r) => r.id))
      await this.createConversation(false)
      this.loaded = true
      void this.refreshModels()
    },

    /** Re-fetch the endpoint's model list (after settings changes). */
    async refreshModels(): Promise<void> {
      const s = useSettingsStore().settings
      try {
        this.models = await listModels(buildBaseUrl(s.endpointUrl), s.apiKey)
      } catch {
        this.models = [] // endpoint unreachable: free-text model id still works
      }
    },

    /** After the settings gate: root default follows the saved chat model. */
    async syncRootModel(): Promise<void> {
      const s = useSettingsStore().settings
      const root = useProjectsStore().projects.find((p) => p.id === 'root')
      if (root) root.model = s.chatModel
      await db.projects.update('root', { model: s.chatModel, updatedAt: Date.now() })
      void this.refreshModels()
    },

    /**
     * Create a conversation and switch to it.
     *
     * The SWITCH is done synchronously, before any IndexedDB round-trip:
     * the conversation must already be active the moment the click
     * handler starts, otherwise a send that follows immediately (the
     * e2e suite does exactly this) lands in the PREVIOUS conversation
     * and the pending switch then aborts its in-flight stream.
     * The root model is read from state (rootModel) for the same reason.
     */
    async createConversation(confidential = false): Promise<ConversationRow> {
      const projects = useProjectsStore()
      const now = Date.now()
      const conv: ConversationRow = {
        id: uid(),
        projectId: projects.activeId,
        title: '',
        confidential,
        model: projects.activeModel,
        createdAt: now,
        updatedAt: now,
      }
      this.conversations.unshift(conv)
      // A confidential conversation being left is NOT discarded here —
      // the UI guard (save / discard / stay) decided already; the store
      // never throws the user's words away on its own.
      this.abort?.abort()
      this.activeId = conv.id
      this.messages = []
      this.nodes = []
      // No DB row yet: the conversation is persisted on its FIRST message
      // (see the contentIds note in state).
      return conv
    },

    async renameConversation(id: string, title: string): Promise<void> {
      const conv = this.conversations.find((c) => c.id === id)
      if (!conv) return
      conv.title = title
      this.touch(conv)
    },

    async deleteConversation(id: string): Promise<void> {
      const conv = this.conversations.find((c) => c.id === id)
      if (conv?.confidential) {
        // Never persisted — nothing in the database to delete or to
        // tombstone (a tombstone for a row that never existed would just
        // ride along in sync for no reason).
        this.conversations = this.conversations.filter((c) => c.id !== id)
        if (this.activeId === id) {
          this.activeId = null
          this.messages = []
          this.nodes = []
          await this.createConversation(false)
        }
        return
      }
      await db.transaction('rw', db.conversations, db.messages, db.tombstones, async () => {
        await db.conversations.delete(id)
        await db.messages.where('conversationId').equals(id).delete()
        // Sync: remember the delete so it wins over a stale copy
        // on the other device instead of being resurrected by a merge.
        await recordTombstone(`conv:${id}`)
        // Flag set INSIDE the delete transaction, atomically with it:
        // writers that committed before it are undone by it, writers that
        // check inside a later transaction see it. A still-streaming turn
        // aborts (the createConversation below) but its finally still
        // runs after the abort — the flag is what keeps it from writing
        // the row back.
        this.deleted.add(id)
      })
      this.contentIds.delete(id)
      this.conversations = this.conversations.filter((c) => c.id !== id)
      if (this.activeId === id) {
        // Never leave an empty state behind: open a fresh conversation.
        this.activeId = null
        this.messages = []
        this.nodes = []
        await this.createConversation(false)
      }
    },

    async setActive(id: string | null): Promise<void> {
      // Synchronous part first (abort, switch): the new conversation is
      // active before the message load hits IndexedDB. (A confidential
      // conversation being left is handled by the UI guard, not here.)
      this.abort?.abort()
      this.activeId = id
      if (!id) {
        this.messages = []
        this.nodes = []
        return
      }
      const conv = this.conversations.find((c) => c.id === id)
      if (!conv) {
        this.messages = []
        this.nodes = []
        return
      }
      if (conv.confidential) {
        // Unreachable in practice (confidential conversations never show
        // in the list): treat as empty rather than guess.
        this.messages = []
        this.nodes = []
        return
      }
      // Load is async; keep showing the new (still empty) view meanwhile.
      this.messages = []
      this.nodes = []
      // A row with no `parentMid` field (a pre-v7 writer) chains in seq order,
      // as the v7 upgrade writes it — tree.ts owns that rule, shared with the
      // conv tools; without it legacy rows are orphans on no shown path.
      const rows = await db.messages.where('conversationId').equals(id).sortBy('seq')
      this.nodes = withLegacyEdges(rows).map(rowToUi)
      // The default branch is the one holding the newest
      // message — what the reader sees when the conversation is opened.
      this.messages = [...defaultPath(this.tree)]
    },

    /**
     * A sync just wrote into this device — bring the
     * ACTIVE conversation up to date with the database, IN PLACE.
     *
     * The rows the reader already has are not touched (same objects, same
     * DOM nodes, same scroll position — that is the point); the rows it
     * lacks join the tree, and one that continues the shown path is
     * appended to it. A sync never switches the branch under the reader;
     * a row on another branch only moves a sibling count.
     *
     * Deferred while a stream runs: the shown path belongs to that turn and
     * the reader is mid-answer, so the rows wait in `syncPatch` and land at
     * the stream end (flushSyncPatch).
     */
    async applySyncPatch(convId: string | null): Promise<void> {
      const id = convId ?? this.activeId
      if (!id || id !== this.activeId) return
      const rows = await db.messages.where('conversationId').equals(id).sortBy('seq')
      // `mid` is the sync identity: seq is this device's insertion order and
      // says nothing about which rows the store already shows.
      const known = new Set(this.nodes.map((m) => m.mid))
      const added = withLegacyEdges(rows).filter((r) => !known.has(r.mid)).map(rowToUi)
      if (!added.length) return
      if (this.isStreaming) {
        this.syncPatch = { convId: id, added }
        return
      }
      this.pushSynced(added)
    },

    /** The patch a running stream deferred, applied where the stream ends
     *  (runAssistant's finally). Synchronous on purpose: it only moves what
     *  the deferred apply already read. */
    flushSyncPatch(): void {
      const patch = this.syncPatch
      if (!patch) return
      this.syncPatch = null
      // The reader moved on meanwhile: the next opening reads the database.
      if (patch.convId === this.activeId) this.pushSynced(patch.added)
    },

    /** Synced rows into the tree, and onto the shown path when they continue
     *  its tip — pushed, never reassigned, so the thread above stays put. */
    pushSynced(added: UiMessage[]): void {
      this.nodes.push(...added)
      for (const m of added) {
        const tip = this.messages[this.messages.length - 1]
        // `mid` is always there (the rows come from withLegacyEdges); the
        // guard is for the tree calls, which cannot work without it. No tip
        // or another parent = another branch: nothing moves on screen, the
        // tree getter just gained a sibling (and its "‹ k/n ›").
        if (!m.mid || !tip || m.parentMid !== tip.mid) continue
        // Down to the newest leaf of that branch (extendToLeaf, as when the
        // reader switches a version), keeping what is already shown.
        const rest = extendToLeaf(this.tree, m.mid)
        for (let i = Math.max(rest.findIndex((n) => n.mid === m.mid), 0); i < rest.length; i++) {
          this.messages.push(rest[i])
        }
      }
    },

    /** Send a user message and stream the assistant answer. `images` are
     *  data URLs riding on the main question; `svgTurns` are pre-built SVG
     *  text turns (svgMessageText) sent BEFORE it, one user message each. */
    async sendMessage(text: string, images: string[] = [], svgTurns: string[] = []): Promise<void> {
      const content = text.trim()
      if ((!content && !images.length && !svgTurns.length) || this.isStreaming || this.compressingActive) return

      let conv = this.activeConversation
      if (!conv) conv = await this.createConversation(false)

      // CreatedAt is captured ONCE here and stored with the row — the
      // in-memory turn and the persisted row must stamp identically.
      const now = Date.now()
      // The question hangs under the shown tip — the last
      // message of the path, `null` on an empty conversation. Sending while
      // an old branch is shown appends THERE, which also makes this branch
      // the newest one.
      let parentMid = this.messages[this.messages.length - 1]?.mid ?? null
      // One user message per SVG turn, chained in order — each hangs under
      // the previous one, the first under the shown tip.
      const svgMsgs: UiMessage[] = []
      for (const svgText of svgTurns) {
        const id = uid()
        svgMsgs.push({ id, mid: id, role: 'user', content: svgText, createdAt: now, parentMid })
        parentMid = id
      }
      const userId = uid()
      const userMsg: UiMessage = {
        id: userId,
        mid: userId,
        role: 'user',
        content,
        ...(images.length ? { images } : {}),
        createdAt: now,
        parentMid,
      }
      const assistantId = uid()
      const assistant: UiMessage = {
        id: assistantId,
        mid: assistantId,
        role: 'assistant',
        content: '',
        streaming: true,
        model: conv.model,
        createdAt: Date.now(),
        parentMid: userId,
      }
      this.nodes.push(...svgMsgs, userMsg, assistant)
      this.messages.push(...svgMsgs, userMsg, assistant)
      // Capture the array and the placeholder (the reactive element,
      // see the note on runAssistant) synchronously, before any await — a
      // conversation switch during the DB round-trips below must not
      // re-target this turn's stream or history.
      const convMessages = this.messages
      const live = convMessages[convMessages.length - 1]
      if (!conv.confidential) {
        // Check-and-write inside ONE transaction: a delete committed
        // before it is seen here and skipped, a delete committed after it
        // simply deletes these rows. Two separate round-trips left a window
        // where a mid-send delete let the conversation put / user message
        // land AFTER the delete and resurrect it.
        await db.transaction('rw', [db.conversations, db.messages], async () => {
          if (this.deleted.has(conv.id)) return
          // First message of this conversation: it exists in the database
          // from now on (menu + DB), per the contentIds rule.
          if (!this.contentIds.has(conv.id)) {
            this.contentIds.add(conv.id)
            await db.conversations.put(plainDeep(conv))
          }
          // Mid: sync identity — a fresh UUID, also the UI message id.
          // Every user message of this send lands in the SAME transaction:
          // the SVG turns first (in order), then the main question.
          for (const m of [...svgMsgs, userMsg]) {
            await db.messages.add({
              conversationId: conv.id,
              role: 'user',
              content: m.content,
              ...(m.images?.length ? { images: m.images } : {}),
              mid: m.id,
              createdAt: now,
              parentMid: m.parentMid,
            })
          }
          // The first question is the provisional title immediately, so the
          // top bar is never "New conversation" while a thinking model dawdles.
          const titleFrom = svgMsgs.length ? svgMsgs[0].content : content
          if (!conv.title && titleFrom) conv.title = titleFrom.length > 40 ? titleFrom.slice(0, 40) + '…' : titleFrom
          this.touch(conv)
        })
      }
      await this.runAssistant(conv, convMessages, live)
    },

    /**
     * The streaming round-trip, shared by send / regenerate / edit-resend.
     *
     * REACTIVITY NOTE (subtle, do not "simplify" away): the assistant
     * placeholder is a plain object pushed into this.messages, and the
     * tokens arrive one by one. Vue only repaints when a property is set
     * THROUGH the reactive array — so we read the message back from the
     * array (`live`, always the last element: all three callers end by
     * pushing the placeholder) and mutate THAT. Mutating the original
     * plain object would update the data silently and the answer would
     * only appear when the stream finished (no token-by-token rendering).
     */
    async runAssistant(conv: ConversationRow, convMessages: UiMessage[], live: UiMessage): Promise<void> {
      const s = useSettingsStore().settings
      this.isStreaming = true
      this.abort = new AbortController()
      let failed = false

      // ConvMessages and live come from the caller, captured
      // synchronously before its first await (a switch during the caller's
      // DB round-trips reassigns this.messages to another array — our
      // bookkeeping below must keep using this one).

      // History = everything before the (empty) streaming placeholder.
      // Assistant turns carry their own reasoning back (reasoning_content):
      // llama.cpp / DeepSeek thinking models expect it in the history.
      //
      // the project's own prompt leads the history — this is
      // the ONLY system message the model ever sees, and it is the user's
      // text. Empty prompt = no system message at all.
      // A confidential conversation gets only local, read-only tools
      // (consult notes and past conversations; write nothing, leave the
      // device nowhere). The property, not an allow-list, decides — see
      // confidentialToolDefinitions.
      const defs = conv.confidential ? confidentialToolDefinitions() : toolDefinitions()

      // The project's own prompt leads the history — this is
      // the ONLY system message the model ever sees, and it is the user's
      // text. Empty prompt = no system message at all.
      const system = useProjectsStore().projects.find((p) => p.id === conv.projectId)?.systemPrompt?.trim()
      // The abort signal, read once: `this.abort` is nulled in `finally`,
      // and TS narrowing does not survive into the `run` closure.
      const signal = this.abort!.signal
      // The tools are scoped to THIS conversation's project for the
      // whole turn. Captured once here — if the user switches (or deletes)
      // the active project mid-turn, the executors must not follow.
      const toolCtx: ToolContext = { projectId: conv.projectId, signal }
      // One attempt: the history is rebuilt per tool list, because a
      // demoted endpoint never saw tools and must never see tool messages
      // either (`replayTools`).
      // Which tool round a failure hits — demotion is only legal on
      // round 0, before any tool has run.
      let lastRound = 0
      // The tool round the new version INHERITS from the answer it
      // replaces, put on the placeholder by regenerate(). It rides the wire
      // right after the question, so the model resumes from it instead of
      // running those tools a second time — and only when this request
      // carries tools: a demoted / tool-less one must never see a tool
      // message either (`replayTools`).
      const kept = live.toolTrace ?? []
      /** What this turn ran, after what it inherited. */
      const withKept = (ran: ChatMessage[]): ChatMessage[] => (kept.length ? [...kept, ...ran] : ran)
      // The wire leads with the DEEPEST checkpoint on this path, then
      // the turns after its anchor. A path without one (a branch forked
      // inside the compressed region) sends everything: full context is
      // always the safe direction, and another branch's checkpoint stays
      // where it is — it is not this branch's business.
      const cps = conv.checkpoints ?? {}
      const head = convMessages.slice(0, -1)
      const anchor = deepestCheckpoint(head as unknown as TreeMessage[], cps)
      const checkpoint = anchor ? cps[anchor]?.text : undefined
      const wireHead = anchor ? head.slice(head.findIndex((m) => m.mid === anchor) + 1) : head
      // The history actually sent, captured for the compaction trigger's fallback
      // estimate (endpoints that report no usage).
      let sentHistory: ChatMessage[] = []
      const run = (toolDefs: typeof defs) => {
        const history: ChatMessage[] = [
          ...(system ? [{ role: 'system' as const, content: system }] : []),
          // The checkpoint is a first USER message on purpose: the project
          // system prompt stays 100% the user's text.
          ...(checkpoint ? [{ role: 'user' as const, content: checkpoint }] : []),
          ...toWireHistory(wireHead, toolDefs.length > 0),
          // The inherited round LAST: question → assistant tool_calls →
          // tool results — the model picks up where the old version stopped.
          ...(toolDefs.length ? kept : []),
        ]
        sentHistory = history
        return streamChatWithTools(
          {
            base: buildBaseUrl(s.endpointUrl),
            apiKey: s.apiKey,
            model: conv.model,
            messages: history,
            signal,
            tools: toolDefs,
            onRound: (r) => {
              lastRound = r
              // The tool round just ended and the next round's reasoning
              // resumes the same block — separate it, or the two halves
              // glue into one line.
              if (r > 0 && live.reasoning && !live.reasoning.endsWith('\n')) {
                live.reasoning += '\n\n'
              }
            },
            onDelta: (chunk) => {
              live.content += chunk
            },
            onReasoning: (chunk) => {
              live.reasoning = (live.reasoning ?? '') + chunk
            },
          },
          async (call) => {
            const result = await executeToolCall(call, toolCtx)
            // Settle the mark — done, plus what the call did. Replace
            // the array (not the object) so Vue sees the change. Only the
            // LAST open mark of this id: some servers reuse ids per round.
            const marks = live.toolActivity ?? []
            let i = marks.length - 1
            while (i >= 0 && (marks[i].callId !== call.id || marks[i].done)) i--
            if (i >= 0) {
              const desc = describeToolCall(call, result)
              live.toolActivity = marks.map((m, j) => (j === i ? { ...m, done: true, ...desc } : m))
            }
            return result
          },
          (label, call) => {
            // `at`: where in the text the call ran, so the mention sits
            // there (content only ever grows, so the offset stays valid).
            live.toolActivity = [
              ...(live.toolActivity ?? []),
              { label, at: live.content.length, name: call.name, callId: call.id, done: false },
            ]
          },
        )
      }

      let usage: { prompt: number; completion: number } | undefined
      try {
        let trace: ChatMessage[]
        try {
          ;({ trace, usage } = await run(defs))
        } catch (err) {
          // The endpoint rejected the `tools` field itself — demote
          // this turn and retry without tools. only round 0, 400/422
          // and the body naming the field (see shouldDemoteTools). A 401
          // (bad key), 404 (unknown model) or a context overflow is a real
          // error the user must see; a later-round failure must not silently
          // restart from the original history. If the retry fails too, that
          // error propagates and is shown as usual.
          if (defs.length === 0 || !shouldDemoteTools(err, lastRound)) throw err
          ;({ trace, usage } = await run([]))
          this.toolsOffCount++
        }
        // The trace is what the model actually saw this turn; keep it so the
        // next turn (and the next device) gets the same context.
        const all = withKept(trace)
        live.toolTrace = all.length ? all : undefined
      } catch (err) {
        // A failure in round ≥ 1 used to kill the rounds that
        // already ran — streamChatWithTools attaches the partial trace to the
        // error. The side effects are real (wiki_create, …), so the trace is
        // kept: it is persisted below (even with empty text) and replayed in
        // every later request, so a Retry cannot run the tool a second time.
        const failedTrace = (err as { trace?: ChatMessage[] } | null)?.trace
        if (failedTrace?.length) live.toolTrace = toRaw(withKept(failedTrace))
        // An abort (stop button) is a normal outcome — with or without
        // text — and no longer an error. Any other failure is surfaced to
        // the user as its own field, never part of the answer.
        const aborted = (err as Error).name === 'AbortError'
        if (aborted) {
          live.stopped = true
          // An abort with no text writes no row (as the old error '' did).
          if (live.content === '') failed = true
        } else {
          failed = true
          live.error = err instanceof Error ? err.message : String(err)
          // unreachable: the fetch itself failed (NetworkError from
          // streamChat); refused: the endpoint answered an HTTP error;
          // other: read the technical detail.
          live.errorKind =
            err instanceof Error && err.name === 'NetworkError'
              ? 'unreachable'
              : err instanceof HttpError
                ? 'refused'
                : 'other'
        }
      } finally {
        // Nothing the model said AND no tools ran — no row is written
        // below, so no compaction either: the pre-set must not block the
        // composer for a turn that never happened.
        const noRow = failed && live.content === '' && !live.toolTrace?.length
        // The trigger is decided HERE, synchronously — maybeCompact
        // spends a DB read before it sets `compression`, and in that window
        // isStreaming would be false with nothing compressing: the Send
        // button comes back and a send leaves with the not-yet-compressed
        // history. Same rule as maybeCompact (compactionDueNow), so the two
        // never disagree; maybeCompact then runs as before and clears it.
        if (
          !conv.confidential &&
          !this.deleted.has(conv.id) &&
          !noRow &&
          this.compression?.status !== 'running' &&
          this.compactionDueNow(conv, usage ? usage.prompt : conv.lastPromptTokens, sentHistory, (live.content ?? '') + (live.reasoning ?? ''))
        ) {
          this.compression = { convId: conv.id, status: 'running' }
        }
        live.streaming = false
        this.isStreaming = false
        this.abort = null
        // A sync patch that waited for this turn lands now —
        // after isStreaming is false, or it would queue itself again.
        this.flushSyncPatch()

        // The conversation may have been deleted (or its project,
        // which deletes it in bulk) while the stream was in flight — the
        // abort came from the delete, this finally still runs, and its
        // writes (assistant row, title put, compaction) must not put the
        // tombstoned row back.
        if (!conv.confidential && !this.deleted.has(conv.id)) {
          if (noRow) {
            // Nothing the model said AND no tools ran — the error block
            // stays in the UI only; there is no row to write, so it cannot
            // come back into the history of a later request. (A failed
            // turn that DID produce text or run tools writes a row carrying
            // `error`/`errorKind`, so the block survives a reload.)
          } else {
            // Keep the endpoint's own count of what we sent (the model's
            // tokenizer) — the compaction trigger compares it to the
            // context window. Number fields: an object would become
            // reactive and IndexedDB could not clone the row.
            if (usage) {
              conv.lastPromptTokens = usage.prompt
              conv.lastCompletionTokens = usage.completion
            }
            // Mid: sync identity — the UI message id is a UUID.
            // toolTrace: the round-trip rides with the answer, so the turn
            // replays identically after a reload and on the paired device.
            await db.messages
              .add({
                conversationId: conv.id,
                role: 'assistant',
                content: live.content,
                model: conv.model,
                reasoning: live.reasoning,
                // plainDeep: `live` and its nested toolActivity marks are
                // Vue proxies (toRaw alone is shallow) — IndexedDB's
                // structuredClone refuses them (DataCloneError), which
                // silently killed tool-calling turns.
                ...(live.toolActivity?.length ? { toolActivity: plainDeep(live.toolActivity) } : {}),
                ...(live.toolTrace?.length ? { toolTrace: plainDeep(live.toolTrace) } : {}),
                // The mark rides the row (spread only on a stop — a
                // complete answer gets no field, and Regenerate replaces
                // the row, so the mark goes with it).
                ...(live.stopped ? { stopped: true } : {}),
                // The error rides the row (spread only on failure —
                // Retry replaces the row, so it goes with it).
                ...(live.error
                  ? { error: live.error, errorKind: live.errorKind }
                  : {}),
                mid: live.id,
                // The message's own stamp, not a fresh Date.now(): the row
                // and the in-memory tree must order identically (the
                // default branch is picked on createdAt).
                createdAt: live.createdAt ?? Date.now(),
                parentMid: live.parentMid ?? null,
              })
              // A failed persist is data loss — never silent.
              .catch((err) => console.error('[clea] failed to persist assistant turn:', err))
            this.touch(conv)
          }
          // Compaction, after the turn is persisted. Fire-and-forget:
          // it must never block or throw into the turn's path. BEFORE the
          // title on purpose: the "running" state was pre-set at the
          // top of this finally, and a title round-trip in between would keep
          // the composer blocked for as long as the endpoint takes to answer.
          // leafMid: the row this turn just wrote — a silent failure
          // writes none, so the path then ends on its question.
          void this.maybeCompact(
            conv,
            sentHistory,
            (live.content ?? '') + (live.reasoning ?? ''),
            noRow ? live.parentMid ?? undefined : live.mid,
          )
          // A real title from the first exchange — with THIS
          // conversation's messages (the user may have switched since).
          // shortcut: "first exchange" means "exactly one user message", so
          // Regenerate/Retry in a one-question chat re-titles on purpose —
          // the second answer is usually better, and the title follows it.
          if (convMessages.filter((m) => m.role === 'user').length === 1) {
            await this.maybeTitle(conv, convMessages)
          }
        }
      }
    },

    /** The trigger decision, in ONE place — runAssistant's finally
     *  asks it synchronously and maybeCompact asks it again; if the two ever
     *  disagreed the UI would stay blocked or unblocked wrongly. */
    compactionDueNow(conv: ConversationRow, promptTokens: number | undefined, sentHistory: ChatMessage[], newContent: string): boolean {
      const max = modelContextLength(this.models.find((m) => m.id === conv.model))
      // used = the endpoint's own count of what we sent, plus the answer
      // that arrived AFTER that count was taken. No usage (the endpoint
      // reports none) = estimate the whole history.
      const used = promptTokens !== undefined
        ? promptTokens + estimateTokens([{ content: newContent }])
        : estimateTokens(sentHistory)
      return compactionDue(max, used)
    },

    /**
     * the compaction check, after an assistant turn ended.
     *
     * Reads the turns fresh from the DB (not the in-memory array): Retry
     * works even after a conversation switch, and every turn that just
     * ended is persisted by the time we get here. Confidential
     * conversations never reach here (they are never persisted, nor
     * compacted).
     *
     * What it reads is the PATH ending on `leafMid`, not every row
     * of the conversation — branches are interleaved in the table.
     */
    async maybeCompact(conv: ConversationRow, sentHistory: ChatMessage[], newContent: string, leafMid?: string): Promise<void> {
      // A compression already running belongs to ANOTHER conversation: the
      // one runAssistant's finally pre-set for THIS conversation must not
      // make us skip ourselves.
      const running = this.compression
      if (conv.confidential || (running?.status === 'running' && running.convId !== conv.id)) return
      // The state may have been pre-set by the finally — every exit
      // below must not leave it stuck on "running".
      const clear = (): void => {
        if (this.compression?.convId === conv.id) this.compression = null
      }
      if (!this.compactionDueNow(conv, conv.lastPromptTokens, sentHistory, newContent)) return clear()

      try {
        const max = modelContextLength(this.models.find((m) => m.id === conv.model))
        const rows = await db.messages.where('conversationId').equals(conv.id).sortBy('seq')
        // The PATH of the turn that just ended, never the whole
        // conversation — a boundary taken over interleaved branches would
        // summarise text the model never saw. Rows without a parentMid
        // (pre-v7 writers) chain in seq order, as they do in setActive.
        const path = pathTo(buildTree(withLegacyEdges(rows)), leafMid ?? '')
        const turns: HistoryTurn[] = path.map((r) => ({
          role: r.role,
          content: r.content,
          images: r.images,
          reasoning: r.reasoning,
          toolTrace: r.toolTrace,
          createdAt: r.createdAt,
        }))

        const boundary = compactionBoundary(turns)
        // Fewer than two user turns on the path: skip. Boundary 0 = the second
        // most recent user turn is the FIRST message: nothing lies strictly
        // before it, so there is nothing to compress yet (two user turns
        // never compact; the first compaction lands on the third one).
        if (boundary === null || boundary === 0) return clear()
        const tail = turns.slice(boundary)
        // {{TARGET_TOKENS}}: what the checkpoint may spend, so that
        // checkpoint + verbatim tail still fits under the reserve.
        const target = Math.max(
          1000,
          max - contextReserve(max) - estimateTokens(tail) - 2000,
        )
        // The transcript starts AFTER the previous checkpoint's anchor: the
        // compressed turns are already summarized, transcribing them again
        // would send them twice.
        const cps = conv.checkpoints ?? {}
        const before = path.slice(0, boundary)
        const prevAnchor = deepestCheckpoint(before, cps)
        const from = prevAnchor ? before.findIndex((n) => n.mid === prevAnchor) + 1 : 0
        this.compression = { convId: conv.id, status: 'running', leafMid }
        const s = useSettingsStore().settings
        let lastErr: unknown
        let checkpoint = ''
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            checkpoint = await runCompressor({
              base: buildBaseUrl(s.endpointUrl),
              apiKey: s.apiKey,
              model: conv.model,
              transcript: buildTranscript(turns.slice(from, boundary), prevAnchor ? cps[prevAnchor]?.text : undefined),
              targetTokens: target,
            })
            lastErr = undefined
            break
          } catch (err) {
            lastErr = err // costs money: bounded at 3 attempts
          }
        }
        if (lastErr !== undefined) throw lastErr
        // Anchor: the mid of the last COMPRESSED message of THIS path —
        // mids survive sync renumbering (seqs don't). the chip sits
        // after the answer that triggered it (the path's tip).
        conv.checkpoints = {
          ...cps,
          [path[boundary - 1].mid]: { text: checkpoint, atMid: path[path.length - 1].mid },
        }
        // The pre-checkpoint fields die with the map: the row is written whole by
        // touch(), so a v6 row's copies vanish from the database too.
        const legacy = conv as ConversationRow & { checkpoint?: string; compactedThroughMid?: string; compactedAtMid?: string }
        delete legacy.checkpoint
        delete legacy.compactedThroughMid
        delete legacy.compactedAtMid
        this.touch(conv)
        clear()
      } catch (err) {
        console.error('[clea] compaction failed:', err)
        if (this.compression?.convId === conv.id) this.compression = { convId: conv.id, status: 'failed', leafMid }
      }
    },

    /** modal "Retry" — a fresh cycle of 3 attempts. */
    async retryCompaction(): Promise<void> {
      const comp = this.compression
      if (!comp || comp.status !== 'failed') return
      const { leafMid } = comp // the failed path — Retry must not pick another branch
      this.compression = null
      const conv = this.conversations.find((c) => c.id === comp.convId)
      if (!conv) return
      void this.maybeCompact(conv, [], '', leafMid)
    },

    /** modal "Skip compression" — close; the trigger re-evaluates at
     *  the next turn end of the same conversation. */
    skipCompaction(): void {
      this.compression = null
    },

    /** Mark tombstoned conversations in bulk (a project delete takes
     *  all of its conversations down). Same guard as deleteConversation. */
    noteDeletedConversations(ids: string[]): void {
      // (a): a project delete takes its conversations down — drop them
      // from contentIds too, else a late touch()/write re-creates a row.
      for (const id of ids) {
        this.deleted.add(id)
        this.contentIds.delete(id)
      }
    },

    /** Stop button: abort the in-flight stream (keeps partial text). */

    /** Stop button: abort the in-flight stream (keeps partial text). */
    stop(): void {
      this.abort?.abort()
    },

    /**
     * A new VERSION of an answer, never a replacement.
     *
     * `index` is an index in `messages` (the shown path); the default is the
     * last assistant message, as before the tree. The new answer is a
     * SIBLING under the same question: the old one and everything after it
     * stay in the tree and in the database, and the new version ends the
     * shown path. Nothing is deleted, no tombstone.
     *
     * One exception, the UI-only failure: a turn that said nothing
     * and ran no tool wrote no row (see `noRow` in runAssistant's finally),
     * so there is no version to keep — it is replaced, as it always was.
     */
    async regenerate(index?: number): Promise<void> {
      const conv = this.activeConversation
      if (!conv || this.isStreaming || this.compressingActive) return
      const at = index ?? lastAssistantIndex(this.messages)
      const target = this.messages[at]
      if (!target) return
      // Tool side effects live outside the tree, so a new version
      // that runs the tools again writes twice. Retry (the target ERRORED)
      // always inherits its round; a finished or stopped one inherits it
      // only when a WRITE tool ran, else it starts clean, as before. The kept
      // round rides the placeholder: runAssistant puts it at the end of the
      // wire history and stores it with the new version.
      const kept = target.error || traceHasWrite(target.toolTrace) ? target.toolTrace ?? [] : []
      const freshId = uid()
      const fresh: UiMessage = {
        id: freshId,
        mid: freshId,
        role: 'assistant',
        content: '',
        streaming: true,
        model: conv.model,
        createdAt: Date.now(),
        parentMid: target.parentMid ?? null,
        // The kept tool lines show at the top of the new answer, at offset 0:
        // the text they were positioned in is gone.
        ...(kept.length
          ? {
              toolTrace: kept,
              toolActivity: (target.toolActivity ?? marksFromTrace(kept) ?? []).map((m) => ({ ...m, at: 0 })),
            }
          : {}),
      }
      if (!target.content && !target.toolTrace?.length) {
        this.nodes = this.nodes.filter((m) => m !== target)
      }
      // Both branches: the new answer is in the tree, or the next turn's
      // parent would be missing from `nodes` until the next reload.
      this.nodes.push(fresh)
      // The placeholder goes in synchronously — the shown path is
      // cut to what precedes the target plus the new version, and nothing
      // in between may re-target this turn.
      this.messages = [...this.messages.slice(0, at), fresh]
      const convMessages = this.messages
      const live = convMessages[convMessages.length - 1]
      await this.runAssistant(conv, convMessages, live)
    },

    /**
     * edit-and-resend: a NEW question — a sibling of the
     * edited one, under the same parent — and its answer. The old question
     * and everything after it stay whole: nothing is mutated, nothing is
     * deleted.
     */
    async editResend(messageIndex: number, newText: string): Promise<void> {
      const conv = this.activeConversation
      if (!conv || this.isStreaming || this.compressingActive) return
      const target = this.messages[messageIndex]
      const content = newText.trim()
      if (!target || target.role !== 'user' || !content) return

      const userId = uid()
      const now = Date.now()
      const user: UiMessage = { id: userId, mid: userId, role: 'user', content, createdAt: now, parentMid: target.parentMid ?? null }
      const answerId = uid()
      const answer: UiMessage = {
        id: answerId,
        mid: answerId,
        role: 'assistant',
        content: '',
        streaming: true,
        model: conv.model,
        createdAt: Date.now(),
        parentMid: userId,
      }
      this.nodes.push(user, answer)
      // The new branch goes in synchronously, before the DB
      // transaction below — a switch in its window must not re-target the
      // turn's stream or history.
      this.messages = [...this.messages.slice(0, messageIndex), user, answer]
      const convMessages = this.messages
      const live = convMessages[convMessages.length - 1]
      if (!conv.confidential) {
        // The same check-and-write transaction as sendMessage — a
        // delete committed before it is seen here and skipped.
        await db.transaction('rw', [db.conversations, db.messages], async () => {
          if (this.deleted.has(conv.id)) return
          if (!this.contentIds.has(conv.id)) {
            this.contentIds.add(conv.id)
            await db.conversations.put(plainDeep(conv))
          }
          await db.messages.add({
            conversationId: conv.id,
            role: 'user',
            content,
            mid: user.mid,
            createdAt: now,
            parentMid: user.parentMid ?? null,
          })
          this.touch(conv)
        })
      }
      await this.runAssistant(conv, convMessages, live)
    },

    /**
     * Show another version — the path down to `mid`, then on
     * to its newest leaf. In memory only, until the next opening. Same
     * guards as regenerate: a stream or a compression owns the conversation.
     */
    showVersion(mid: string): void {
      if (this.isStreaming || this.compressingActive) return
      const path = extendToLeaf(this.tree, mid)
      if (!path.length) return
      this.messages = [...path]
    },

    /** The "‹ 2/3 ›" navigator: where `mid` sits among its siblings,
     *  oldest first. A message alone is "1 of 1". */
    versionsOf(mid: string): { index: number; count: number } {
      const sibs = siblings(this.tree, mid)
      const index = sibs.findIndex((m) => m.mid === mid)
      return { index: index < 0 ? 0 : index, count: sibs.length || 1 }
    },

    /** The navigator's siblings, oldest first: the mids "‹ ›" steps
     *  over, so a click is `showVersion(siblingMids(mid)[k ± 1])`. Separate
     *  from `versionsOf`, whose shape the store tests pin. */
    siblingMids(mid: string): string[] {
      return siblings(this.tree, mid).map((m) => m.mid)
    },

    /** cascade: model change applies to the conversation AND becomes
     *  that conversation's project-level default for future ones. */
    async setModel(model: string): Promise<void> {
      const conv = this.activeConversation
      if (!conv || !model) return
      conv.model = model
      await db.projects.update(conv.projectId, { model, updatedAt: Date.now() })
      const p = useProjectsStore().projects.find((x) => x.id === conv.projectId)
      if (p) p.model = model
      if (!conv.confidential) this.touch(conv)
    },

    /**
     * switch the active project: abort any stream, then open a
     * fresh conversation in the target project. (A confidential
     * conversation being left is handled by the UI guard, not here.)
     * No-op when the chat already sits in that project.
     */
    async switchProject(id: string): Promise<void> {
      if (this.activeConversation?.projectId === id) return
      this.abort?.abort()
      useProjectsStore().setActive(id)
      await this.createConversation(false)
    },

    /**
     * (bars v2): the user chose "leave without saving" (or the
     * conversation is empty) — drop the confidential conversation from
     * memory. It was never persisted, so there is nothing to delete.
     * Callers must already have decided (the leave guard asked); the
     * navigation itself follows in their own step.
     */
    discardConfidential(): void {
      const cur = this.activeConversation
      if (!cur?.confidential) return
      this.conversations = this.conversations.filter((c) => c.id !== cur.id)
      if (this.activeId === cur.id) {
        this.activeId = null
        this.messages = []
        this.nodes = []
      }
    },

    /**
     * (bars v2): "save" — the active confidential conversation becomes
     * a regular conversation of the CURRENT project (root included, when
     * that is the project open). From here on it is a normal conversation:
     * title (first message, truncated), tools, sync and export all apply.
     */
    async saveConversation(): Promise<void> {
      const conv = this.activeConversation
      if (!conv?.confidential) return
      const q = this.messages.find((m) => m.role === 'user')?.content ?? ''
      if (!conv.title) conv.title = q.slice(0, 60)
      conv.confidential = false
      conv.updatedAt = Date.now()
      await db.transaction('rw', db.conversations, db.messages, async () => {
        // Plain copy: `conv` is a reactive proxy (see the touch() note).
        await db.conversations.put(plainDeep(conv))
        // The WHOLE tree, every version included — a saved
        // conversation keeps its branches, in creation order.
        const kept = [...this.nodes]
          .filter((m) => m.content)
          .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        for (const m of kept) {
          await db.messages.add({
            conversationId: conv.id,
            role: m.role,
            content: m.content,
            model: m.model,
            reasoning: m.reasoning,
            // plainDeep: same DataCloneError as the runAssistant write.
            ...(m.toolActivity?.length ? { toolActivity: plainDeep(m.toolActivity) } : {}),
            ...(m.toolTrace?.length ? { toolTrace: plainDeep(m.toolTrace) } : {}),
            // A stopped answer is kept as-is, mark included.
            ...(m.stopped ? { stopped: true } : {}),
            // Same for a failed answer, error block included.
            ...(m.error
              ? { error: m.error, errorKind: m.errorKind }
              : {}),
            mid: m.mid ?? m.id,
            createdAt: m.createdAt ?? Date.now(),
            parentMid: m.parentMid ?? null,
          })
        }
      })
      this.contentIds.add(conv.id)
      this.conversations.sort((a, b) => b.updatedAt - a.updatedAt)
    },

    /** Bump updatedAt and keep the list ordered.
     *
     *  NOTE: `conv` comes from reactive state — IndexedDB cannot clone a
     *  Vue proxy, so we always persist a plain copy. A SHALLOW copy is not
     *  enough since the `checkpoints` map: reading a nested object through
     *  the proxy hands back a proxy (DataCloneError), and only plainDeep
     *  unwraps the whole row. */
    touch(conv: ConversationRow): void {
      conv.updatedAt = Date.now()
      // Only persist conversations that already have a DB row (content);
      // an empty conversation must not be created by a model change etc.
      if (!conv.confidential && this.contentIds.has(conv.id) && !this.deleted.has(conv.id)) {
        void db.conversations.put(plainDeep(conv))
      }
      this.conversations.sort((a, b) => b.updatedAt - a.updatedAt)
    },

    /** title from question + answer; fallback = truncated question.
     *  `messages` is the array captured at stream start: reading
     *  this.messages here would use whatever conversation the user
     *  switched to while the stream was in flight. */
    async maybeTitle(conv: ConversationRow, messages: UiMessage[]): Promise<void> {
      const q = messages.find((m) => m.role === 'user')?.content ?? ''
      const a = messages.find((m) => m.role === 'assistant')?.content ?? ''
      const s = useSettingsStore().settings
      try {
        conv.title = await generateTitle(buildBaseUrl(s.endpointUrl), s.apiKey, conv.model, q, a)
      } catch {
        conv.title = q.length > 40 ? q.slice(0, 40) + '…' : q
      }
      // Same guard as runAssistant's finally — a deleted conversation
      // is not re-created by its title persist.
      if (conv.title && !conv.confidential && !this.deleted.has(conv.id)) {
        // Plain copy: `conv` is a reactive proxy (see note in touch()).
        await db.conversations.put(plainDeep(conv)).catch((err) => {
          console.error('[clea] failed to persist title:', err)
        })
      }
    },
  },
})
