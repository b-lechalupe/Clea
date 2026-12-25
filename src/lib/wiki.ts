// The wiki data layer.
//
// A wiki entry is one Markdown note in a namespace (a project id, or
// "root" for home). Scope is enforced HERE, before any data is returned:
// every function takes the allowed namespaces and never sees a row outside
// them — the same "the closure IS the scope" rule as app-tools.ts.
//
// Revisions: every update snapshots the PREVIOUS version (last
// mAX_REVISIONS kept), so any edit is recoverable.

import { db, uid, recordTombstone } from './db.ts'
import type { WikiRow } from './db.ts'

/** soft history: keep the last N revisions per entry. */
export const MAX_REVISIONS = 10

/** The namespaces a session may touch.
 *  At the root project the scope is just the root — never twice. */
export function allowedNamespaces(activeProjectId: string): string[] {
  return activeProjectId === 'root' ? ['root'] : ['root', activeProjectId]
}

/** All entries in the given namespaces, most recently updated first. */
export async function listWikiEntries(namespaces: string[]): Promise<WikiRow[]> {
  const rows = await db.wiki.where('namespace').anyOf(namespaces).toArray()
  return rows.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** One entry, or null if it does not exist OR lives outside the scope.
 *  Foreign ids are indistinguishable from missing ones on purpose:
 *  the model must never learn that another project's data exists. */
export async function getWikiEntry(id: string, namespaces: string[]): Promise<WikiRow | null> {
  const row = await db.wiki.get(id)
  return row && namespaces.includes(row.namespace) ? row : null
}

/** Create an entry. `namespace` must be in the allowed set. */
export async function createWikiEntry(
  namespace: string,
  data: { title: string; content: string; tags?: string[]; summary?: string; source: WikiRow['source'] },
): Promise<WikiRow> {
  if (!data.title.trim()) throw new Error('A wiki entry needs a non-empty title.')
  const now = Date.now()
  const row: WikiRow = {
    id: uid(),
    namespace,
    title: data.title.trim(),
    content: data.content,
    tags: data.tags ?? [],
    ...(data.summary ? { summary: data.summary } : {}),
    source: data.source,
    createdAt: now,
    updatedAt: now,
  }
  return db.transaction('rw', db.wiki, db.projects, db.tombstones, async () => {
    // (b): check INSIDE the transaction — a namespace whose project
    // row is gone AND tombstoned (deleteProject) is a dead lane, never an
    // orphan note. (A plain missing row stays legal: fixtures, and
    // namespaces that never had a row here.)
    if (namespace !== 'root' && !(await db.projects.get(namespace))
      && (await db.tombstones.get('proj:' + namespace))) {
      throw new Error(`The project behind namespace "${namespace}" no longer exists — no note was written.`)
    }
    await db.wiki.add(row)
    return row
  })
}

/**
 * Surgical edit: the model sends only the changed text, the host applies
 * it. Every oldText must occur EXACTLY ONCE in the original content and
 * the spans must not overlap — anything else comes back as a retryable
 * error, never a partial apply. (Full replacement stays `WikiPatch.content`.)
 */
export function applyEdits(
  content: string,
  edits: Array<{ oldText: string; newText: string }>,
): { ok: true; content: string } | { ok: false; error: string } {
  const spans: Array<{ start: number; end: number; newText: string }> = []
  for (let i = 0; i < edits.length; i++) {
    const { oldText, newText } = edits[i]
    if (oldText === '') return { ok: false, error: `edits[${i}].oldText must not be empty.` }
    let matches = 0
    for (let from = content.indexOf(oldText); from !== -1; from = content.indexOf(oldText, from + 1)) matches++
    if (matches === 0)
      return { ok: false, error: `edits[${i}]: oldText not found — open the note (wiki_open) and copy the exact text, whitespace included.` }
    if (matches > 1)
      return { ok: false, error: `edits[${i}]: oldText matches ${matches} places — extend it until it is unique.` }
    const start = content.indexOf(oldText)
    const end = start + oldText.length
    if (spans.some((s) => start < s.end && end > s.start))
      return { ok: false, error: `edits[${i}]: overlaps an earlier edit — split it or merge them.` }
    spans.push({ start, end, newText })
  }
  // Back to front: earlier spans keep their offsets.
  let out = content
  for (const s of [...spans].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, s.start) + s.newText + out.slice(s.end)
  }
  return { ok: true, content: out }
}

export interface WikiPatch {
  title?: string
  content?: string
  tags?: string[]
  summary?: string
  source: WikiRow['source']
}

/** Patch computed INSIDE the update transaction: `current` is the
 *  fresh row, so two concurrent updates cannot patch the same old version.
 *  Returning a string aborts — nothing is written, the string comes back
 *  to the caller as-is (a retryable error). */
export type WikiPatchFn = (current: WikiRow) => WikiPatch | string

/** Replace/patch an entry.
 *  Reads the current row INSIDE its rw transaction (Dexie
 *  serializes rw transactions on these tables, so a concurrent update
 *  sees this one's fresh row), then snapshots the previous version as a
 *  revision and trims the history to the last MAX_REVISIONS. Returns the
 *  new row, or null if the entry is outside the scope (same null as
 *  "missing", see above); with a `WikiPatchFn`, its error string. */
export function updateWikiEntry(id: string, namespaces: string[], patch: WikiPatch): Promise<WikiRow | null>
export function updateWikiEntry(id: string, namespaces: string[], patch: WikiPatchFn): Promise<WikiRow | null | string>
export async function updateWikiEntry(
  id: string,
  namespaces: string[],
  patch: WikiPatch | WikiPatchFn,
): Promise<WikiRow | null | string> {
  return db.transaction('rw', [db.wiki, db.wikiRevisions, db.projects, db.tombstones], async () => {
    const prev = await getWikiEntry(id, namespaces)
    if (!prev) return null
    // (b): the project this note lives in may have been deleted (its
    // row is gone and tombstoned) — refuse the write; the error string is
    // the same abort convention as a patch error.
    if (prev.namespace !== 'root' && !(await db.projects.get(prev.namespace))
      && (await db.tombstones.get('proj:' + prev.namespace))) {
      return `The project this note belongs to no longer exists — the note was not changed.`
    }
    const p = typeof patch === 'function' ? patch(prev) : patch
    if (typeof p === 'string') return p

    const next: WikiRow = {
      ...prev,
      ...(p.title !== undefined ? { title: p.title.trim() || prev.title } : {}),
      ...(p.content !== undefined ? { content: p.content } : {}),
      ...(p.tags !== undefined ? { tags: p.tags } : {}),
      ...(p.summary !== undefined ? { summary: p.summary } : {}),
      source: p.source,
      updatedAt: Date.now(),
    }

    // Snapshot the version being replaced, then keep only the newest N.
    // id is a uid, not `entryId:ts`: two updates in the same millisecond
    // (fast tool rounds) would collide on a timestamp-based key.
    await db.wikiRevisions.add({ id: uid(), entryId: id, title: prev.title, content: prev.content, ts: prev.updatedAt })
    // sortBy() follows the query direction; the .equals() collection
    // queries ascending, so the oldest revisions are at the front (and
    // get trimmed).
    const history = await db.wikiRevisions.where('entryId').equals(id).sortBy('ts')
    for (const stale of history.slice(0, Math.max(0, history.length - MAX_REVISIONS))) {
      await db.wikiRevisions.delete(stale.id)
    }
    // The vector indexes title+summary+content — a change to any of
    // them leaves a stale vector. Drop it so the derived backlog
    // (ensurePendingEmbeddings) re-embeds the entry; tags-only patches
    // don't enter the embedded text and keep their vector.
    const row = { ...next }
    if (row.title !== prev.title || row.content !== prev.content || row.summary !== prev.summary) {
      delete row.embedding
    }
    await db.wiki.put(row)
    return row
  })
}

/** Hard delete an entry and its revision history (out of scope = no-op).
 *  Leaves a `wiki:<id>` tombstone so a later sync cannot resurrect the
 *  entry from a peer that still holds it (same rule as projects). */
export async function deleteWikiEntry(id: string, namespaces: string[]): Promise<boolean> {
  return db.transaction('rw', [db.wiki, db.wikiRevisions, db.tombstones], async () => {
    const row = await getWikiEntry(id, namespaces)
    if (!row) return false
    await db.wiki.delete(id)
    await db.wikiRevisions.where('entryId').equals(id).delete()
    await recordTombstone(`wiki:${id}`)
    return true
  })
}

/** the entry's revision history, oldest first (for the UI). */
export async function listRevisions(entryId: string, namespaces: string[]): Promise<Array<{ title: string; content: string; ts: number }>> {
  const entry = await getWikiEntry(entryId, namespaces)
  if (!entry) return []
  const rows = await db.wikiRevisions.where('entryId').equals(entryId).sortBy('ts')
  return rows.map((r) => ({ title: r.title, content: r.content, ts: r.ts }))
}
