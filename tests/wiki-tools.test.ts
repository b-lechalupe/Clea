// The wiki tools: scope is enforced by the host, not the schema.
//   node --test tests/wiki-tools.test.ts
// Runs the real executors through executeToolCall (the exact path the
// chat takes), on fake-indexeddb with a real Pinia store. A project OUT
// of scope exists in the database for the whole file: nothing the model
// can do with these tools may ever reveal or touch it.
import 'fake-indexeddb/auto'
import test from 'node:test'
import assert from 'node:assert'
import { createPinia, setActivePinia } from 'pinia'

import { db, uid } from '../src/lib/db.ts'
import { createWikiEntry, getWikiEntry, listRevisions } from '../src/lib/wiki.ts'
import { executeToolCall } from '../src/lib/tools.ts'
import { registerWikiTools } from '../src/lib/wiki-tools.ts'
import { useProjectsStore } from '../src/stores/projects.ts'

setActivePinia(createPinia())
registerWikiTools()

const PROJECTS = [
  { id: 'root', name: 'Clea', systemPrompt: '', model: '', createdAt: 1 },
  { id: 'p1', name: 'Studio', systemPrompt: '', model: '', createdAt: 2 },
  { id: 'p2', name: 'Foreign', systemPrompt: '', model: '', createdAt: 3 },
]

/** The turn context: a conversation living in p1 (Tools are
 *  scoped to the CONVERSATION's project, not the UI's active one). */
const turnCtx = { projectId: 'p1', signal: new AbortController().signal }

/** One tool call, exactly as the chat would make it. */
async function call(name: string, args: Record<string, unknown>, ctx = turnCtx): Promise<string> {
  return executeToolCall({ id: uid(), name, arguments: JSON.stringify(args) }, ctx)
}

test.before(async () => {
  for (const p of PROJECTS) await db.projects.add({ ...p, updatedAt: p.createdAt })
  const projects = useProjectsStore()
  projects.projects = [...PROJECTS]
  projects.activeId = 'p1'
})

test('wiki_create: defaults to the active project, "root" works, foreign is refused', async () => {
  const r1 = await call('wiki_create', { title: 'N1', content: 'c1' })
  assert.match(r1, /Note created/)
  const id1 = /id ([\w-]+)/.exec(r1)?.[1]
  assert.strictEqual((await getWikiEntry(id1!, ['p1']))?.content, 'c1') // filed in p1

  const r2 = await call('wiki_create', { title: 'N2', content: 'c2', namespace: 'root', tags: ['a'], summary: 's' })
  const id2 = /id ([\w-]+)/.exec(r2)?.[1]
  const e2 = await getWikiEntry(id2!, ['root'])
  assert.deepStrictEqual(e2?.tags, ['a'])
  assert.strictEqual(e2?.summary, 's')

  // The model names a project it cannot touch: refused, and the reply
  // only ever lists the namespaces in scope.
  const r3 = await call('wiki_create', { title: 'N3', content: 'c3', namespace: 'p2' })
  assert.match(r3, /not allowed/)
  assert.doesNotMatch(r3, /Foreign/)
  assert.strictEqual(await db.wiki.count(), 2)
})

test('wiki_open: full entry in scope; foreign and unknown ids are indistinguishable', async () => {
  const created = await call('wiki_create', { title: 'Openable', content: '# Hello\n\nbody text' })
  const id = /id ([\w-]+)/.exec(created)?.[1]
  const open = await call('wiki_open', { id: id! })
  assert.match(open, /Title: Openable/)
  assert.match(open, /# Hello/)

  const foreign = await createWikiEntry('p2', { title: 'Secret', content: 'do not show', source: 'user' })
  assert.strictEqual(await call('wiki_open', { id: foreign.id }), 'No such note in this scope.')
  assert.strictEqual(await call('wiki_open', { id: 'does-not-exist' }), 'No such note in this scope.')
})

test('wiki_update: patches, replaces content, keeps a revision, rejects empty', async () => {
  const created = await call('wiki_create', { title: 'T', content: 'v1' })
  const id = /id ([\w-]+)/.exec(created)?.[1]

  const r1 = await call('wiki_update', { id: id!, title: 'T2' })
  assert.match(r1, /Note updated: "T2"/)
  assert.strictEqual((await getWikiEntry(id!, ['p1']))?.content, 'v1') // untouched

  await call('wiki_update', { id: id!, content: 'v2' })
  const revs = await listRevisions(id!, ['p1'])
  assert.strictEqual(revs.length, 2) // EVERY update snapshots the previous version
  assert.strictEqual(revs[revs.length - 1].content, 'v1') // the replaced content is recoverable

  assert.match(await call('wiki_update', { id: id! }), /at least one field/)
  assert.match(await call('wiki_update', { id: 'p2-entry-missing', content: 'x' }), /No such note/)
})

test('wiki_delete: hard delete in scope; foreign ids are no-ops', async () => {
  const created = await call('wiki_create', { title: 'Bye', content: 'x' })
  const id = /id ([\w-]+)/.exec(created)?.[1]
  const r = await call('wiki_delete', { id: id! })
  assert.match(r, /Note deleted: "Bye"/)
  assert.strictEqual(await getWikiEntry(id!, ['p1']), null)

  const foreign = await createWikiEntry('p2', { title: 'Secret 2', content: 'x', source: 'user' })
  assert.strictEqual(await call('wiki_delete', { id: foreign.id }), 'No such note in this scope.')
  assert.ok(await getWikiEntry(foreign.id, ['p2'])) // still there
})

test('wiki_search: refuses foreign namespaces; degrades to "no match" without a worker', async () => {
  const refused = await call('wiki_search', { query: 'anything', namespace: 'p2' })
  assert.match(refused, /not allowed/)
  // Node has no Web Worker: searchWiki answers empty, the tool stays
  // graceful. (The browser path is covered by the engine tests.)
  assert.strictEqual(await call('wiki_search', { query: 'anything' }), 'No notes matched.')
  assert.match(await call('wiki_search', {}), /needs a "query"/)
})

test('Scope follows the conversation project, not the active one', async () => {
  const projects = useProjectsStore()
  assert.strictEqual(projects.activeId, 'p1')
  // Call 1 of the round (a conversation living in p1): create a note.
  const created = await call('wiki_create', { title: 'Pinned', content: 'in p1' })
  const id = /id ([\w-]+)/.exec(created)?.[1]
  assert.ok(id)

  // The user switches the UI to another project MID-TURN.
  projects.activeId = 'root'

  // Call 2 of the same round must still run in p1's scope.
  assert.match(await call('wiki_open', { id }), /Title: Pinned/)
  const again = await call('wiki_create', { title: 'Still p1', content: 'x' })
  const id2 = /id ([\w-]+)/.exec(again)?.[1]
  assert.ok(await getWikiEntry(id2!, ['p1'])) // filed in p1, not root
  assert.strictEqual(await getWikiEntry(id2!, ['root']), null)

  projects.activeId = 'p1' // leave the store as the other tests expect it
})

// W-ALL: without embeddings the search is keyword-only
// and misses entries written with other words. `query: "*"` lists EVERY
// entry in scope (no k bound), most recently updated first, as
// "N. [id] title — namespace" with the summary on the next line when
// there is one — so the model can see the real titles and open the right
// one. It needs no search engine (works without the worker). Foreign
// entries never appear. The description tells the model about it.
test('wiki_search "*": every entry in scope, newest first, no k bound, never a foreign one', async () => {
  // 2 ms apart: distinct updatedAt, so "newest first" is one order.
  for (let i = 0; i < 12; i++, await new Promise((r) => setTimeout(r, 2))) await createWikiEntry(i % 2 ? 'root' : 'p1', { title: `Bulk ${i}`, content: `c${i}`, source: 'user', ...(i === 3 ? { summary: 'The summary of Bulk 3.' } : {}) })
  const secret = await createWikiEntry('p2', { title: 'Foreign secret', content: 'x', source: 'user' })
  const expected = (await db.wiki.where('namespace').anyOf(['root', 'p1']).toArray()).sort((a, b) => b.updatedAt - a.updatedAt)
  assert.ok(expected.length > 12)

  const out = await call('wiki_search', { query: '*', k: 3 })
  const ids = [...out.matchAll(/^\d+\. \[([\w-]+)\]/gm)].map((m) => m[1])
  assert.deepStrictEqual([...ids].sort(), expected.map((e) => e.id).sort(), 'all of them, k ignored')
  // Newest first (entries of earlier tests may share a millisecond).
  const at = new Map(expected.map((e) => [e.id, e.updatedAt]))
  ids.forEach((id, i) => { if (i) assert.ok(at.get(ids[i - 1])! >= at.get(id)!, 'newest first') })
  assert.doesNotMatch(out, /Foreign secret/)
  assert.ok(!ids.includes(secret.id))
  const bulk3 = expected.find((e) => e.title === 'Bulk 3')!
  assert.match(out, new RegExp(`\\[${bulk3.id}\\] Bulk 3 — Clea\\n   The summary of Bulk 3\\.`))
  const bulk0 = expected.find((e) => e.title === 'Bulk 0')!
  assert.match(out, new RegExp(`\\[${bulk0.id}\\] Bulk 0 — Studio(\\n\\d|$)`), 'no summary: no second line')

  // The namespace filter still applies, and still refuses foreign ones.
  const rootOnly = await call('wiki_search', { query: '*', namespace: 'root' })
  assert.doesNotMatch(rootOnly, /— Studio/)
  assert.match(rootOnly, /Bulk 1 — Clea/)
  assert.match(await call('wiki_search', { query: '*', namespace: 'p2' }), /not allowed/)
  // " * " is the same request.
  assert.strictEqual(await call('wiki_search', { query: ' * ' }), out)
})

test('wiki_search "*": an empty scope says so; the description mentions "*"', async () => {
  const projects = useProjectsStore()
  projects.projects = [...projects.projects, { id: 'p3', name: 'Empty', systemPrompt: '', model: '', createdAt: 4, updatedAt: 4 }]
  await db.wiki.where('namespace').equals('root').delete()
  assert.strictEqual(await call('wiki_search', { query: '*' }, { projectId: 'p3', signal: new AbortController().signal }), 'The wiki has no entries in this scope yet.')
  const def = (await import('../src/lib/tools.ts')).toolDefinitions().find((d) => d.name === 'wiki_search')!
  assert.match(def.description, /"\*"/)
})

// Through the tool: `edits` read the note, patched it, then wrote —
// two edit calls at once (a model's parallel calls, or the user saving)
// lost one of the two edits. The read and the patch belong in the write.
test('Two concurrent wiki_update edits on one note both apply', async () => {
  const projects = useProjectsStore()
  projects.projects = PROJECTS.map((p) => ({ ...p, updatedAt: p.createdAt }))
  const e = await createWikiEntry('p1', { title: 'Shared', content: 'alpha beta gamma', source: 'user' })
  const out = await Promise.all([
    call('wiki_update', { id: e.id, edits: [{ oldText: 'alpha', newText: 'ALPHA' }] }),
    call('wiki_update', { id: e.id, edits: [{ oldText: 'gamma', newText: 'GAMMA' }] }),
  ])
  for (const r of out) assert.match(r, /Note updated/)
  assert.strictEqual((await getWikiEntry(e.id, ['p1']))?.content, 'ALPHA beta GAMMA')
})

// An update that changes nothing (edits whose oldText === newText, or
// the same content again) wrote a revision anyway and bumped updatedAt,
// which then wins the last-writer-wins merge on sync. Nothing changes →
// the tool says so; no revision, no new updatedAt.
test('A no-op wiki_update writes nothing and says so', async () => {
  const e = await createWikiEntry('p1', { title: 'Stable', content: 'alpha beta', source: 'user' })
  const before = (await getWikiEntry(e.id, ['p1']))!.updatedAt
  await new Promise((r) => setTimeout(r, 5))
  const r1 = await call('wiki_update', { id: e.id, edits: [{ oldText: 'alpha', newText: 'alpha' }] })
  assert.match(r1, /nothing to change/i)
  const r2 = await call('wiki_update', { id: e.id, content: 'alpha beta', title: 'Stable' })
  assert.match(r2, /nothing to change/i)
  assert.strictEqual((await listRevisions(e.id, ['p1'])).length, 0)
  assert.strictEqual((await getWikiEntry(e.id, ['p1']))!.updatedAt, before)
  // A real change still lands.
  assert.match(await call('wiki_update', { id: e.id, edits: [{ oldText: 'beta', newText: 'gamma' }] }), /Note updated/)
  assert.strictEqual((await listRevisions(e.id, ['p1'])).length, 1)
})
