// Local persistence layer, built on Dexie (a thin wrapper around IndexedDB).
//
// All data lives in the browser profile — nothing is ever sent to a
// server of ours. IndexedDB is chosen over localStorage
// because it handles structured, larger data: conversations, wiki entries
// with their vectors, settings and sync state.
//
// Schema strategy (Dexie "versions"):
//   v1 — `kv`: a simple key/value store for application settings.
//   v2 — `projects`, `conversations`, `messages` (chat).
//        The root project (id "root", the home scope "Clea") is seeded on
//        first use.
//   v3 — `tombstones`: deleted rows survive the merge.
//   v4 — `pairings` (device sync).
//   v5 — `mid` index on `messages` + backfill: rows are
//        addressed by mid, not seq, which sync renumbers).
//   v6 — `wiki`, `wikiRevisions` (RAG as a wiki).
//   v7 — `parentMid` on messages + the `[conversationId+mid]` index, and
//        one `checkpoints` map on conversations (Sync V2: conversations are
//        trees).
// Each milestone bumps the version so Dexie migrates user data safely.

import Dexie, { type Table } from 'dexie'
import type { ChatMessage } from './chat'

/** One row of the key/value store: a named application setting. */
export interface KvRow {
  key: string
  value: unknown
}

/** a project: a namespace for conversations + RAG.
 *
 *  `systemPrompt` is the user-owned system prompt of this project;
 *  it is sent on the wire from.
 */
export interface ProjectRow {
  id: string
  name: string
  systemPrompt: string
  /** project-level default model. */
  model: string
  createdAt: number
  /** last change (sync LWW). Optional: pre-sync rows lack it —
   *  the merge falls back to createdAt. */
  updatedAt?: number
}

/** A compaction checkpoint of one branch, keyed by its anchor mid in
 *  `ConversationRow.checkpoints`: the standing summary of everything before
 *  the anchor, plus where the UI puts the "compressed" chip. */
export interface Checkpoint {
  text: string
  atMid: string
}

/** a conversation. `confidential`: never persisted at all — such rows
 *  are never written to this table; they live only in the chat store. */
export interface ConversationRow {
  id: string
  projectId: string
  /** empty until generated after the first answer. */
  title: string
  confidential: boolean
  /** conversation-level model; cascades to the project default. */
  model: string
  createdAt: number
  updatedAt: number
  /** The checkpoints of this conversation, one per anchor
   *  mid — the compressed region IS the root→anchor path, so branches
   *  sharing a prefix share its checkpoint and a branch never compressed
   *  sends its full path. A conversation never compressed has no map at
   *  all. Rides the row into the sync state like any other content;
   *  a confidential conversation never has one. Non-indexed, no
   *  version bump. Replaces the three pre-checkpoint fields (checkpoint,
   *  compactedThroughMid, compactedAtMid), which the v7 upgrade reads and
   *  the store deletes when it rewrites a row — see the upgrade below. */
  checkpoints?: Record<string, Checkpoint>
  /** `usage` of the last request of this conversation, from the
   *  endpoint's own response (the model's own tokenizer for exactly the
   *  history sent). The compaction trigger compares the prompt count
   *  against the model's context window. Two NUMBER fields on purpose:
   *  an object here would be made reactive by the store and IndexedDB's
   *  structuredClone would refuse the row (DataCloneError, cf. toRaw on
   *  toolTrace in runAssistant). */
  lastPromptTokens?: number
  lastCompletionTokens?: number
}

/** One chat message. `seq` is auto-incremented and orders messages. */
export interface MessageRow {
  seq?: number
  conversationId: string
  role: 'user' | 'assistant'
  content: string
  /** the user turn's image attachments — data URLs, verbatim, re-sent in
   *  every later request. User rows only. Non-indexed field: old rows
   *  simply lack it, no version bump. */
  images?: string[]
  /** Model that produced the message (assistant only), for display. */
  model?: string
  /** The model's reasoning ("thinking") text, when it emitted any.
   *  Non-indexed field: old rows simply lack it, no version bump. */
  reasoning?: string
  /** globally unique message id — the sync identity of the message,
   *  and the ONLY address the app uses to update/delete a row (seq is
   *  renumbered by sync, mid is not). Written on every new message;
   *  pre-sync rows were backfilled with `legacy:<conversationId>:<seq>`
   *  in v5 — the same value lib/tree.ts computes on the fly. */
  mid?: string
  /** The mid of the parent message — the tree edge. `null` on
   *  the root of a branch. Optional and unwritten by today's writers on
   *  purpose: the unit that adds edit/regenerate siblings starts writing it,
   *  until then rows created here are chained by v7's upgrade only. Non-
   *  indexed (nothing filters on it alone; the path walk starts from a
   *  leaf). */
  parentMid?: string | null
  /** last content change (sync LWW); falls back to createdAt. */
  updatedAt?: number
  /** the tool round-trips of this assistant turn, in wire
   *  order (an assistant message with `tool_calls`, then one `tool` result
   *  per call). Stored ON the turn rather than as separate rows on purpose:
   *  a round is atomic with its answer, so regenerate / edit-resend / a
   *  sync apply can never leave a tool result whose call the model never
   *  saw. Non-indexed field — old rows lack it, no version bump.
   *  confidential conversations never reach this table at all. */
  toolTrace?: ChatMessage[]
  /** the human-readable tool marks of this assistant turn — the label
   *  plus `at`, the offset into `content` where the call ran (the UI
   *  renders the mention inline at that spot). -1 = derived from the trace
   *  (legacy rows), rendered at the top. Non-indexed field: old rows simply
   *  lack it, no version bump. */
  toolActivity?: { label: string; at: number }[]
  /** The user stopped this answer — the UI keeps its
   *  "Answer stopped." line after a reload. Assistant rows only,
   *  written only when the turn was stopped; a complete answer has no
   *  field at all. Non-indexed field: old rows simply lack it, no
   *  version bump. */
  stopped?: boolean
  /** The assistant turn failed — the UI keeps its error block
   *  after a reload. Assistant rows only, written only when the turn
   *  failed (a complete answer has no field at all); the matching
   *  `errorKind` tells the UI which block to render. Non-indexed
   *  fields: old rows simply lack them, no version bump. */
  error?: string
  errorKind?: 'unreachable' | 'refused' | 'other'
  createdAt: number
}

/** a delete marker for sync: "this device deleted entity <key> at
 *  <ts>". Keys: `conv:<id>` / `proj:<id>`. Lets a delete win against a
 *  stale live copy on the other device instead of resurrecting it.
 *  NEVER expires: a marker is a key + a timestamp, so even a decade of
 *  deletes is a few tens of KB — there is nothing to garbage-collect,
 *  and expiring them would resurrect deletes whenever a rarely-synced
 *  device comes back online. */
export interface TombstoneRow {
  key: string
  ts: number
}

/** a wiki entry: one Markdown note in a namespace.
 *
 *  `tags` are free-form on purpose: the user and the assistant file
 *  entries as they see fit, and nothing in the app reads a tag's meaning.
 *  `summary` is a one-sentence purpose the model writes, used in retrieval.
 */
export interface WikiRow {
  id: string
  /** Namespace: a project id, or "root" for the home scope. */
  namespace: string
  title: string
  content: string
  tags: string[]
  summary?: string
  /** Who wrote the last revision — the user in the UI, or the assistant
   *  via a tool (dual editing). */
  source: 'user' | 'assistant'
  /** One vector per chunk of this entry — `vectors` follows
   *  entryChunks(row) (chunk.ts) exactly, same order, one per chunk —
   *  with the model that produced them. An entry's vector score in
   *  search is its BEST chunk's cosine (lib/rag/engine.ts). "Pending" =
   *  missing OR from another model OR lacking `vectors` (previous rows
   *  stored a single `vector` instead; they are simply re-embedded, no
   *  migration) — derived, never a flag: a closed app loses nothing,
   *  the next boot flushes the backlog (lib/rag/rag.ts). Non-indexed
   *  field, no version bump. */
  embedding?: { model: string; vectors: number[][] }
  createdAt: number
  updatedAt: number
}

/** one stored revision of a wiki entry (soft history, last N).
 *  Written by updateWikiEntry BEFORE the new content replaces the old,
 *  so every update is recoverable. */
export interface WikiRevisionRow {
  /** A uid (a timestamp key would collide on same-ms updates). */
  id: string
  entryId: string
  title: string
  content: string
  ts: number
}

/** a paired device (sync): the peer's identity + the shared secret
 *  that authenticates sessions. Removing the row un-pairs. */
export interface PairingRow {
  peerDeviceId: string
  peerName: string
  /** 256-bit pairing secret (hex). Auth-only — never content crypto. */
  psk: string
  /** relay room this pairing lives in: presence is shared
   *  ONLY within a room, so strangers never see each other's devices.
   *  Non-indexed field — pre-room rows lack it and are simply isolated. */
  room?: string
  pairedAt: number
}

// PK types are `string`/`number` (not literal types) so lookups accept
// dynamic keys.
export const db = new Dexie('clea') as Dexie & {
  kv: Table<KvRow, string>
  projects: Table<ProjectRow, string>
  conversations: Table<ConversationRow, string>
  messages: Table<MessageRow, number>
  tombstones: Table<TombstoneRow, string>
  pairings: Table<PairingRow, string>
  wiki: Table<WikiRow, string>
  wikiRevisions: Table<WikiRevisionRow, string>
}

db.version(1).stores({
  // `key` is the primary index.
  kv: 'key',
})

db.version(2).stores({
  projects: 'id, createdAt',
  conversations: 'id, projectId, updatedAt',
  messages: '++seq, conversationId, createdAt',
})

db.version(3).stores({
  tombstones: 'key',
})

db.version(4).stores({
  pairings: 'peerDeviceId',
})

db.version(5).stores({
  // Index `mid`: regenerate / edit-resend address rows by mid, not seq
  // (sync renumbers seq, a stale in-memory seq could delete another
  // conversation's row). The upgrade backfills pre-sync rows so EVERY
  // row has a mid — the `mid ?? legacy:<conv>:<seq>` fallback in
  // lib/tree.ts keeps producing the same values for rows on other devices.
  messages: '++seq, conversationId, createdAt, mid',
}).upgrade(async (txn) => {
  const t = txn.table('messages')
  const rows = (await t.toArray()).filter((r) => !r.mid)
  await Promise.all(rows.map((r) => t.update(r.seq!, { mid: `legacy:${r.conversationId}:${r.seq}` })))
})

db.version(6).stores({
  // `namespace` indexed: the scope check filters on it.
  wiki: 'id, namespace, updatedAt',
  wikiRevisions: 'id, entryId',
})

db.version(7).stores({
  // `[conversationId+mid]` is the sync identity of a message (Sync V2).
  // `++seq` stays the primary key on purpose: a compound primary key would
  // rebuild the whole table, and seq is still the local insertion order.
  // The index is deliberately NOT unique (`&`): dedup is the merge's job,
  // and a unique index would fail the upgrade on any odd old row.
  messages: '++seq, conversationId, createdAt, mid, [conversationId+mid]',
}).upgrade(async (txn) => {
  const t = txn.table<MessageRow, number>('messages')
  // One load, group in memory, one write: the upgrade turns every existing
  // conversation into a single-branch tree — each message's parent is the
  // previous message of the same conversation in seq order (seq is global,
  // so the grouping is what makes the chain per conversation).
  const byConversation = new Map<string, MessageRow[]>()
  for (const row of await t.toArray()) {
    const list = byConversation.get(row.conversationId)
    if (list) list.push(row)
    else byConversation.set(row.conversationId, [row])
  }
  const chained: MessageRow[] = []
  for (const list of byConversation.values()) {
    list.sort((a, b) => a.seq! - b.seq!)
    for (const [i, row] of list.entries()) row.parentMid = i === 0 ? null : list[i - 1].mid ?? null
    chained.push(...list)
  }
  await t.bulkPut(chained)

  // The three compaction fields become one map keyed by the anchor.
  // The store reads and writes the MAP only, and deletes the old fields
  // from a row it rewrites — until then they stay on old rows, harmless.
  type Compacted = ConversationRow & { checkpoint?: string; compactedThroughMid?: string; compactedAtMid?: string }
  const c = txn.table<Compacted, string>('conversations')
  const compacted = (await c.toArray()).filter((r) => r.checkpoint && r.compactedThroughMid)
  for (const r of compacted) {
    const anchor = r.compactedThroughMid! // the filter above proved it
    r.checkpoints = { [anchor]: { text: r.checkpoint!, atMid: r.compactedAtMid ?? anchor } }
  }
  if (compacted.length) await c.bulkPut(compacted)
})

/**
 * Generate a unique id (UUIDv4-shaped).
 *
 * Prefers the native crypto.randomUUID(), but that API only exists in
 * *secure* contexts (https, or localhost). A phone reaching the app over
 * http://<LAN-IP> is NOT a secure context, so we fall back to building a
 * v4-shaped id from crypto.getRandomValues — which works everywhere.
 */
export function uid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40 // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // variant 10
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Read one setting; returns null if it has never been saved. */
export async function kvGet<T>(key: string): Promise<T | null> {
  const row = await db.kv.get(key)
  return row ? (row.value as T) : null
}

/** Create or replace one setting.
 *
 *  NOTE: `value` must be plain-clonable (IndexedDB uses structured clone).
 *  Never pass a reactive (Vue/Pinia) proxy — call sites copy first.
 */
export async function kvSet(key: string, value: unknown): Promise<void> {
  await db.kv.put({ key, value })
}

/** record that this device deleted an entity (sync). */
export async function recordTombstone(key: string): Promise<void> {
  await db.tombstones.put({ key, ts: Date.now() })
}
