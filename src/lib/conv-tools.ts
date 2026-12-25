// Conversation exploration tools.
//
// Scope: {home, the conversation's project} — the SAME two lanes as the
// wiki (one mental model across the app), resolved by the
// host for the whole turn (Ctx.projectId, never the UI's
// active one). A conversation id outside that set is indistinguishable
// from a missing one. Read-only on purpose: there is no tool to modify or
// delete a conversation.
//
// Both tools are local and read-only, so they stay exposed in
// confidential chats — the host filters the registry,
// see confidentialToolDefinitions.

import { t } from './i18n.ts'
import { db, type ConversationRow, type MessageRow } from './db.ts'
import { registerTool } from './tools.ts'
import { buildTree, defaultPath, leaves, pathTo, withLegacyEdges, type Tree } from './tree.ts'
import { useProjectsStore } from '../stores/projects.ts'

/** A message row with its tree edges resolved (`withLegacyEdges`) — what the
 *  tree walks. A conversation is a tree, and the tools read one
 *  BRANCH of it, not the interleaved rows. */
type Row = MessageRow & { mid: string; parentMid: string | null }

/** Rows in seq order — the order `withLegacyEdges` chains them in. */
function bySeq(rows: MessageRow[]): MessageRow[] {
  return [...rows].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
}

/** The first 8 words of a message, `…` when it goes on: the header names a
 *  branch in a few words. */
function firstWords(text: string): string {
  const words = text.trim().split(/\s+/)
  return words.length > 8 ? words.slice(0, 8).join(' ') + '…' : words.join(' ')
}

/** The one header line of a branched conversation: how many branches
 *  there are, which one is shown, and where each other one splits off it.
 *  `listed` is the shown path, content-filtered — the messages conv_read
 *  lists, so its positions are the ones the line talks about. */
function branchHeader(tree: Tree<Row>, leaf: Row, listed: Row[], branches: Row[]): string {
  const on = new Set(listed.map((m) => m.mid))
  const parts: string[] = []
  for (const other of branches) { // oldest leaf first
    if (other.mid === leaf.mid) continue
    const path = pathTo(tree, other.mid).filter((m) => m.content)
    const split = path.findIndex((m) => !on.has(m.mid))
    if (split < 0) continue // nothing of it lies off the shown path
    parts.push(`${other.mid.slice(0, 8)} (splits at message ${split + 1}: "${firstWords(path[split].content)}")`)
  }
  const shown = leaf.mid === tree.newest?.mid ? 'the newest' : leaf.mid.slice(0, 8)
  return `${branches.length} branches, showing ${shown}. Others: ${parts.join(', ')}`
}

/** The project ids this turn may see: Clea (root) + the conversation's
 *  project. From a root conversation that is just root. */
function allowedProjects(projectId: string): string[] {
  return projectId === 'root' ? ['root'] : ['root', projectId]
}

function projectLabel(id: string): string {
  // Display names only — never scope.
  return useProjectsStore().projects.find((p) => p.id === id)?.name ?? id
}

function day(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10)
}

/** Accent- and case-fold, CHARACTER BY CHARACTER, keeping for each folded
 *  character the index it came from: a word found in the fold can then
 *  slice the ORIGINAL text, so accented text never shifts the snippet
 *  window (NFD is not length-preserving: "é" is one character, two once
 *  decomposed). */
function fold(text: string): { folded: string; at: number[] } {
  let folded = ''
  const at: number[] = []
  for (let i = 0; i < text.length; i++) {
    const f = text[i].normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    folded += f
    for (let j = 0; j < f.length; j++) at.push(i)
  }
  return { folded, at }
}

/** Query words: runs of letters/digits, folded, de-duplicated. Deliberately
 *  NOT rag/engine's tokenize — that one drops stopwords and single
 *  letters, which here would silently answer "no match" for a word the
 *  user asked for (and it does not fold accents). */
function queryWords(query: string): string[] {
  return [...new Set(fold(query).folded.match(/[\p{L}\p{N}]+/gu) ?? [])]
}

/** One line of context around the first occurrence of `word` (folded),
 *  sliced from the ORIGINAL text. */
function snippet(text: string, folded: string, at: number[], word: string): string {
  const i = at[folded.indexOf(word)] ?? 0
  const start = Math.max(0, i - 60)
  const end = Math.min(text.length, i + word.length + 100)
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '')
}

export function registerConvTools(): void {
  registerTool(
    {
      name: 'conv_search',
      description:
        'Search past conversations in this project and your general Clea chats — ' +
        'when the user refers to something discussed earlier. Every word is looked up. ' +
        'Use "*" as the query to list the most recent conversations. ' +
        'Returns conversation ids, titles, dates and a matching snippet; open one with conv_read.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to look for.' },
          k: { type: 'number', description: 'Max results (default 5).' },
        },
        required: ['query'],
      },
      activity: () => t('tools.convSearch'),
      // The line shows the searched words, in quotes.
      describe: (args) => (typeof args.query === 'string' ? { detail: args.query } : {}),
    },
    async (args, ctx) => {
      if (typeof args.query !== 'string' || !args.query.trim()) return 'conv_search needs a "query" string.'
      const k = typeof args.k === 'number' && args.k > 0 ? Math.min(Math.floor(args.k), 10) : 5
      const allowed = allowedProjects(ctx.projectId)
      const convs = await db.conversations.where('projectId').anyOf(allowed).toArray()
      if (!convs.length) return 'No conversations in scope.'
      const line = (c: ConversationRow, i: number, detail: string) =>
        `${i + 1}. [${c.id}] ${c.title || '(untitled)'} — ${day(c.updatedAt)} (${projectLabel(c.projectId)})\n   ${detail}`
      if (args.query.trim() === '*') {
        return [...convs]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, k)
          .map((c, i) => line(c, i, 'recent'))
          .join('\n')
      }
      const words = queryWords(args.query)
      // Chained once, for every in-scope row: the branch check needs to know which
      // BRANCH a match is on, so the scan works on rows with their edges.
      const msgs: Row[] = withLegacyEdges(bySeq(await db.messages.where('conversationId').anyOf(convs.map((c) => c.id)).toArray()))
      // One pass over the messages: each message is folded once, and
      // we keep per conversation the words it holds plus every message that
      // matched. Every row is grouped too — the branch check needs the whole
      // chain, not only the matches.
      type Entry = { words: Set<string>; hits: { row: Row; word: string }[] }
      const allRows = new Map<string, Row[]>()
      const byConv = new Map<string, Entry>()
      for (const m of msgs) {
        const group = allRows.get(m.conversationId)
        if (group) group.push(m)
        else allRows.set(m.conversationId, [m])
        if (typeof m.content !== 'string') continue
        const f = fold(m.content)
        const held = words.filter((w) => f.folded.includes(w))
        if (!held.length) continue
        const e: Entry = byConv.get(m.conversationId) ?? { words: new Set<string>(), hits: [] }
        for (const w of held) e.words.add(w)
        e.hits.push({ row: m, word: held[0] })
        byConv.set(m.conversationId, e)
      }
      // The snippet prefers a match ON the default branch — the one the
      // reader lands on — and falls back to the first match elsewhere. The
      // tree is built for the matched conversations only.
      const pickSnippet = (convId: string, hits: Entry['hits']): string => {
        const on = new Set(defaultPath(buildTree(allRows.get(convId)!)).map((m) => m.mid))
        const hit = hits.find((h) => on.has(h.row.mid)) ?? hits[0]!
        const f = fold(hit.row.content)
        return snippet(hit.row.content, f.folded, f.at, hit.word)
      }
      const hits: { conv: ConversationRow; score: number; titleHit: boolean; snippet?: string }[] = []
      for (const conv of convs) {
        const title = fold(conv.title).folded
        const e: Entry = byConv.get(conv.id) ?? { words: new Set<string>(), hits: [] }
        let titleHit = false
        for (const w of words) {
          if (title.includes(w)) {
            e.words.add(w)
            titleHit = true
          }
        }
        if (!e.words.size) continue
        hits.push({
          conv,
          score: e.words.size,
          titleHit,
          snippet: e.hits.length ? pickSnippet(conv.id, e.hits) : undefined,
        })
      }
      if (!hits.length) return 'No conversations matched.'
      hits.sort(
        (a, b) => b.score - a.score || Number(b.titleHit) - Number(a.titleHit) || b.conv.updatedAt - a.conv.updatedAt,
      )
      return hits.slice(0, k).map((h, i) => line(h.conv, i, h.snippet ?? 'title match')).join('\n')
    },
    { readOnly: true },
  )

  registerTool(
    {
      name: 'conv_read',
      description:
        'Read a past conversation by id (from conv_search): its newest branch, oldest first ' +
        '(last_n keeps only the final n). Read-only — conversations cannot be modified.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The conversation id (from conv_search).' },
          last_n: { type: 'number', description: 'Optional: keep only the last n messages.' },
          branch: { type: 'string', description: 'Optional: a branch id from the header line, to read another version.' },
        },
        required: ['id'],
      },
      activity: () => t('tools.convRead'),
      // The line shows the reread conversation's title (the result
      // opens with it, errors included).
      describe: (_args, result) => {
        const m = /^Conversation "(.*)"/.exec(result)
        return m ? { detail: m[1] } : {}
      },
    },
    async (args, ctx) => {
      if (typeof args.id !== 'string') return 'conv_read needs an "id" string.'
      const allowed = allowedProjects(ctx.projectId)
      const conv = (await db.conversations.get(args.id)) ?? undefined
      // Out-of-scope ids are indistinguishable from missing ones.
      if (!conv || !allowed.includes(conv.projectId)) return 'No such conversation in this scope.'
      const tree = buildTree(withLegacyEdges(bySeq(await db.messages.where('conversationId').equals(conv.id).toArray())))
      const branches = leaves(tree)
      // The default branch is the one holding the newest message;
      // `branch` names another one by its leaf id — 8 characters, or all of it.
      const wanted = typeof args.branch === 'string' ? args.branch.trim() : ''
      const leaf = wanted ? branches.find((b) => b.mid.startsWith(wanted)) : tree.newest
      if (wanted && !leaf) return 'No such branch in this conversation.'
      const shown = (leaf ? pathTo(tree, leaf.mid) : []).filter((m) => m.content) // plumbing is not conversation
      const n = typeof args.last_n === 'number' && args.last_n > 0 ? Math.floor(args.last_n) : null
      const tail = n ? shown.slice(-n) : shown
      if (!tail.length) return `Conversation "${conv.title || '(untitled)'}" has no messages.`
      const title = `Conversation "${conv.title || '(untitled)'}" — ${day(conv.updatedAt)}, ${projectLabel(conv.projectId)}`
      // One branch prints exactly what it printed before the tree.
      const header = leaf && branches.length > 1 ? `\n${branchHeader(tree, leaf, shown, branches)}` : ''
      return title + header + '\n\n' + tail.map((m) => `[${m.role}] ${m.content}`).join('\n\n')
    },
    { readOnly: true },
  )
}
