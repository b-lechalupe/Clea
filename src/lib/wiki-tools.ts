// The assistant's wiki tools: dual editing.
//
// Scope is enforced by the host BEFORE any data reaches the model: every
// executor resolves against {root, the conversation's project} for the whole
// turn (The UI's active project may change mid-turn) and
// refuses anything else. The model never names another project — a
// foreign namespace comes back as "not allowed", listing only the two
// it may use, and a foreign id is indistinguishable from a missing one
//.
//
// `namespace` is OPTIONAL on search/create: omitting it means "the whole
// allowed scope" (search) or "the current project" (create), so the
// model does not need to know project ids in the common case.

import { t } from './i18n.ts'
import { searchWiki, syncEntry } from './rag/rag.ts'
import { registerTool } from './tools.ts'
import { allowedNamespaces, applyEdits, createWikiEntry, deleteWikiEntry, getWikiEntry, listWikiEntries, updateWikiEntry, type WikiPatch } from './wiki.ts'
import { useProjectsStore } from '../stores/projects.ts'
import type { WikiRow } from './db.ts'

/** The namespaces this session may touch, plus display names. The project
 *  is the CONVERSATION's, passed in — never the UI's active one. */
function scope(projectId: string) {
  const ns = allowedNamespaces(projectId)
  return {
    projectId,
    ns,
    labels: Object.fromEntries(useProjectsStore().projects.map((p) => [p.id, p.name])),
  }
}

/** Validate the optional `namespace` argument. Returns the namespace(s)
 *  to use, or a readable error naming ONLY the allowed ones. */
function resolveNamespace(arg: unknown, fallback: 'all' | 'current', projectId: string): string[] | string {
  const { ns, labels } = scope(projectId)
  const allowed = ns.map((n) => `'${n}' (${labels[n] ?? n})`).join(' or ')
  if (arg === undefined) return fallback === 'all' ? ns : [projectId]
  if (typeof arg !== 'string' || !ns.includes(arg)) {
    return `Namespace not allowed here — the only namespaces in scope are ${allowed}.`
  }
  return [arg]
}

function nsLabel(id: string): string {
  // Display names only — never scope.
  return useProjectsStore().projects.find((p) => p.id === id)?.name ?? id
}

function formatEntry(e: WikiRow): string {
  const lines = [
    `Title: ${e.title}`,
    `Id: ${e.id}`,
    `Namespace: ${nsLabel(e.namespace)} (${e.namespace})`,
    e.tags.length ? `Tags: ${e.tags.join(', ')}` : null,
    e.summary ? `Summary: ${e.summary}` : null,
    `Updated: ${new Date(e.updatedAt).toISOString()} (last writer: ${e.source})`,
    '',
    e.content || '(empty note)',
  ]
  return lines.filter((l): l is string => l !== null).join('\n')
}

export function registerWikiTools(): void {
  registerTool(
    {
      name: 'wiki_search',
      description:
        'Search your notes — the wiki *is* your memory. ' +
        'At the start of a conversation, load relevant context about the user and the topic before answering. ' +
        'Returns ids, titles and snippets — open a promising result with wiki_open. ' +
        'Use "*" as the query to list every entry (titles and summaries) when a search finds nothing.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to look for.' },
          k: { type: 'number', description: 'Max results (default 5).' },
          namespace: {
            type: 'string',
            description: 'Optional: restrict to one namespace ("root" for Clea, or the current project).',
          },
        },
        required: ['query'],
      },
      activity: () => t('tools.wikiSearch'),
      // The line shows the searched words, in quotes.
      describe: (args) => (typeof args.query === 'string' ? { detail: args.query } : {}),
    },
    async (args, ctx) => {
      if (typeof args.query !== 'string' || !args.query.trim()) return 'wiki_search needs a "query" string.'
      const resolved = resolveNamespace(args.namespace, 'all', ctx.projectId)
      if (typeof resolved === 'string') return resolved
      // "*" is a plain listing (no search engine, no k bound): every entry
      // in scope, newest first, so the model sees the real titles.
      if (args.query.trim() === '*') {
        const rows = await listWikiEntries(resolved)
        if (!rows.length) return 'The wiki has no entries in this scope yet.'
        return rows
          .map((e, i) => {
            const base = `${i + 1}. [${e.id}] ${e.title} — ${nsLabel(e.namespace)}`
            return e.summary ? `${base}\n   ${e.summary}` : base
          })
          .join('\n')
      }
      const k = typeof args.k === 'number' && args.k > 0 ? Math.min(Math.floor(args.k), 10) : 5
      const hits = await searchWiki(args.query.trim(), k, resolved)
      if (!hits.length) return 'No notes matched.'
      return hits
        .map(
          (h, i) =>
            `${i + 1}. [${h.id}] ${h.title} — ${nsLabel(h.namespace)} (score ${h.score.toFixed(2)})\n   ${h.snippet}`,
        )
        .join('\n')
    },
    { readOnly: true },
  )

  registerTool(
    {
      name: 'wiki_open',
      description: 'Open one wiki note by id: full Markdown content, tags, summary, updated date.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'The note id (from wiki_search).' } },
        required: ['id'],
      },
      activity: () => t('tools.wikiOpen'),
      // The line links the opened entry; an error result has no
      // "Title: …" line, so it gets neither detail nor link.
      describe: (args, result) => {
        const title = /^Title: (.+)$/m.exec(result)?.[1]
        return title && typeof args.id === 'string' ? { detail: title, entryId: args.id } : {}
      },
    },
    async (args, ctx) => {
      if (typeof args.id !== 'string') return 'wiki_open needs an "id" string.'
      const { ns } = scope(ctx.projectId)
      const entry = await getWikiEntry(args.id, ns)
      // Out-of-scope ids are indistinguishable from missing ones.
      if (!entry) return 'No such note in this scope.'
      return formatEntry(entry)
    },
    { readOnly: true },
  )

  registerTool(
    {
      name: 'wiki_create',
      description:
        'Create a wiki note (Markdown). The wiki is your memory — it is cheap and you are encouraged to use it: ' +
        'distill durable facts, never chat dumps. The Clea (root) project holds transversal information about the user; ' +
        'other projects hold project-specific notes — file accordingly (current project by default, namespace "root" for Clea). ' +
        'Write a one-sentence summary — retrieval uses it. ' +
        'The user reads and edits these notes in the app: keep them organized and cleanly formatted.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          content: { type: 'string', description: 'The note content in Markdown.' },
          summary: { type: 'string', description: 'One-sentence purpose of the note.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Short lowercase words.' },
          namespace: { type: 'string', description: 'Optional: "root" (Clea) or the current project id.' },
        },
        required: ['title', 'content'],
      },
      activity: () => t('tools.wikiCreate'),
      // The line links the created entry (the result names it).
      describe: (_args, result) => {
        const m = /^Note created: "(.*)" \(id (\S+),/.exec(result)
        return m ? { detail: m[1], entryId: m[2] } : {}
      },
    },
    async (args, ctx) => {
      if (typeof args.title !== 'string' || !args.title.trim()) return 'wiki_create needs a "title" string.'
      if (typeof args.content !== 'string') return 'wiki_create needs a "content" string.'
      const resolved = resolveNamespace(args.namespace, 'current', ctx.projectId)
      if (typeof resolved === 'string') return resolved
      // create files in ONE namespace: the conversation's project, or the one named.
      const target = resolved[0]
      const tags = Array.isArray(args.tags) ? args.tags.filter((x): x is string => typeof x === 'string') : []
      const entry = await createWikiEntry(target, {
        title: args.title,
        content: args.content,
        tags,
        ...(typeof args.summary === 'string' && args.summary.trim() ? { summary: args.summary.trim() } : {}),
        source: 'assistant',
      })
      void syncEntry(entry.id)
      return `Note created: "${entry.title}" (id ${entry.id}, ${nsLabel(entry.namespace)}).`
    },
  )

  registerTool(
    {
      name: 'wiki_update',
      description:
        'Update a wiki note by id — prefer updating an existing note over creating a near-duplicate. ' +
        'Pass only the fields to change; for the body prefer `edits` (surgical, only the changed text) ' +
        'over `content` (full replacement, for rewrites). The previous version is kept as a revision. ' +
        'The user reads and edits these notes in the app: keep them organized and cleanly formatted.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string', description: 'Full replacement content in Markdown. Mutually exclusive with edits.' },
          edits: {
            type: 'array',
            description:
              'Exact replacements instead of a full content: each oldText must occur exactly once in the note — ' +
              'open it with wiki_open first and copy the text verbatim (whitespace included).',
            items: {
              type: 'object',
              properties: { oldText: { type: 'string' }, newText: { type: 'string' } },
              required: ['oldText', 'newText'],
            },
          },
          summary: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['id'],
      },
      activity: () => t('tools.wikiUpdate'),
      // The line links the updated entry (the result names it).
      describe: (_args, result) => {
        const m = /^Note updated: "(.*)" \(id (\S+)\)/.exec(result)
        return m ? { detail: m[1], entryId: m[2] } : {}
      },
    },
    async (args, ctx) => {
      if (typeof args.id !== 'string') return 'wiki_update needs an "id" string.'
      const patch: WikiPatch = { source: 'assistant' }
      if (typeof args.title === 'string') patch.title = args.title
      if (typeof args.content === 'string') patch.content = args.content
      if (typeof args.summary === 'string') patch.summary = args.summary
      if (Array.isArray(args.tags)) patch.tags = args.tags.filter((x): x is string => typeof x === 'string')
      const edits = Array.isArray(args.edits) ? args.edits : null
      if (patch.content !== undefined && edits) return 'wiki_update: pass either `content` (full replacement) or `edits`, not both.'
      if (Object.keys(patch).length === 1 && !edits) return 'wiki_update needs at least one field to change.'
      const { ns } = scope(ctx.projectId)
      if (edits) {
        if (edits.length === 0) return 'wiki_update: `edits` is empty.'
        if (edits.some((e) => typeof e?.oldText !== 'string' || e.oldText === '' || typeof e?.newText !== 'string'))
          return 'wiki_update: each edit needs non-empty "oldText" and "newText" strings.'
      }
      // The read (and applyEdits) happen inside the same rw
      // transaction as the write, so two concurrent updates cannot apply
      // to the same old version (error string comes back as-is). The
      // same comparison catches no-op updates — nothing is written, so no
      // revision and no updatedAt bump to win the LWW merge on sync.
      const updated = await updateWikiEntry(args.id, ns, (current: WikiRow) => {
        const p: WikiPatch = { ...patch }
        if (edits) {
          const res = applyEdits(current.content, edits as Array<{ oldText: string; newText: string }>)
          if (!res.ok) return res.error
          p.content = res.content
        }
        const next = {
          title: p.title !== undefined ? p.title.trim() || current.title : current.title,
          content: p.content !== undefined ? p.content : current.content,
          tags: p.tags ?? current.tags,
          summary: p.summary !== undefined ? p.summary : current.summary,
        }
        const same =
          next.title === current.title &&
          next.content === current.content &&
          next.summary === current.summary &&
          next.tags.length === current.tags.length &&
          next.tags.every((tag, i) => tag === current.tags[i])
        return same
          ? `Nothing to change: "${current.title}" is already up to date (id ${current.id}).`
          : p
      })
      if (typeof updated === 'string') return updated
      if (!updated) return 'No such note in this scope.'
      void syncEntry(updated.id)
      return `Note updated: "${updated.title}" (id ${updated.id}).`
    },
  )

  registerTool(
    {
      name: 'wiki_delete',
      description:
        'Delete a wiki note by id, permanently. Open it with wiki_open first and be sure it is the right note.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      activity: () => t('tools.wikiDelete'),
      // The title only — the entry is gone, nothing to link.
      describe: (_args, result) => {
        const m = /^Note deleted: "(.*)"/.exec(result)
        return m ? { detail: m[1] } : {}
      },
    },
    async (args, ctx) => {
      if (typeof args.id !== 'string') return 'wiki_delete needs an "id" string.'
      const { ns } = scope(ctx.projectId)
      const entry = await getWikiEntry(args.id, ns)
      if (!entry) return 'No such note in this scope.'
      await deleteWikiEntry(args.id, ns)
      void syncEntry(args.id)
      return `Note deleted: "${entry.title}".`
    },
  )
}
