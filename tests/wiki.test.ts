// The wiki data layer: scoped CRUD + revision retention.
//   node --test tests/wiki.test.ts
// fake-indexeddb gives Node real IndexedDB semantics (Dexie's test
// companion), so the scope checks and the 10-revision trim are tested
// against an actual database, not a mock.
import 'fake-indexeddb/auto'
import test from 'node:test'
import assert from 'node:assert'

import { allowedNamespaces, applyEdits, createWikiEntry, deleteWikiEntry, getWikiEntry, listRevisions, listWikiEntries, MAX_REVISIONS, updateWikiEntry } from '../src/lib/wiki.ts'

// Two projects + home, the shape of every session scope.
const SCOPE_A = allowedNamespaces('p1') // root + p1
const SCOPE_B = allowedNamespaces('p2') // root + p2

test('allowedNamespaces: home + current project, root-only at root', () => {
  assert.deepStrictEqual(allowedNamespaces('root'), ['root'])
  assert.deepStrictEqual(SCOPE_A, ['root', 'p1'])
  assert.deepStrictEqual(SCOPE_B, ['root', 'p2'])
})

test('create + list: entries stay inside their namespaces', async () => {
  await createWikiEntry('root', { title: 'Home note', content: 'hello', source: 'user' })
  await createWikiEntry('p1', { title: 'Project note', content: 'world', tags: ['a'], source: 'assistant' })
  await createWikiEntry('p2', { title: 'Other project', content: 'secret', source: 'user' })

  const a = await listWikiEntries(SCOPE_A)
  const titles = a.map((e) => e.title).sort()
  assert.deepStrictEqual(titles, ['Home note', 'Project note']) // no p2 leak

  const rootOnly = await listWikiEntries(allowedNamespaces('root'))
  assert.deepStrictEqual(rootOnly.map((e) => e.title), ['Home note'])
})

test('scope: a foreign entry is indistinguishable from a missing one', async () => {
  assert.strictEqual(await getWikiEntry('nope', SCOPE_A), null)
  const e = await createWikiEntry('p2', { title: 'Foreign', content: 'x', source: 'user' })
  assert.strictEqual(await getWikiEntry(e.id, SCOPE_A), null)
  // update and delete are silent no-ops across the scope, too
  assert.strictEqual(await updateWikiEntry(e.id, SCOPE_A, { content: 'pwned', source: 'user' }), null)
  assert.strictEqual(await deleteWikiEntry(e.id, SCOPE_A), false)
  assert.strictEqual((await getWikiEntry(e.id, SCOPE_B)).content, 'x')
})

test('update: full replacement, bumps updatedAt, keeps source tracking', async () => {
  const e = await createWikiEntry('p1', { title: 'Pricing', content: 'v1', source: 'user' })
  const v2 = await updateWikiEntry(e.id, SCOPE_A, { content: 'v2', tags: ['x'], source: 'assistant' })
  assert.ok (v2)
  assert.strictEqual(v2.content, 'v2')
  assert.strictEqual(v2.source, 'assistant')
  assert.deepStrictEqual(v2.tags, ['x'])
  assert.strictEqual(v2.title, 'Pricing') // untouched fields survive
  assert.ok(v2.updatedAt >= e.updatedAt)
  // an empty title does not wipe the existing one
  const v3 = await updateWikiEntry(e.id, SCOPE_A, { title: '   ', content: 'v3', source: 'user' })
  assert.strictEqual(v3?.title, 'Pricing')
  await deleteWikiEntry(e.id, SCOPE_A)
})

test('revisions: every update is recoverable, trimmed to the last 10', async () => {
  const e = await createWikiEntry('root', { title: 'Journal', content: 'v0', source: 'user' })
  // A real 2 ms tick between updates: the revision ts is the PREVIOUS
  // row's updatedAt (set inside updateWikiEntry), so ties in the same
  // millisecond would make the trim order ambiguous.
  const tick = () => new Promise((r) => setTimeout(r, 2))
  for (let i = 1; i <= 12; i++) {
    await tick()
    await updateWikiEntry(e.id, SCOPE_A, { content: `v${i}`, source: 'user' })
  }
  const revs = await listRevisions(e.id, SCOPE_A)
  assert.strictEqual(revs.length, MAX_REVISIONS)
  // oldest kept is v2 (v0, v1 fell off), newest is v11, live is v12
  assert.strictEqual(revs[0].content, 'v2')
  assert.strictEqual(revs[revs.length - 1].content, 'v11')
  assert.strictEqual((await getWikiEntry(e.id, SCOPE_A))?.content, 'v12')
  await deleteWikiEntry(e.id, SCOPE_A)
})

test('revisions die with the entry', async () => {
  const e = await createWikiEntry('p1', { title: 'Temp', content: 'a', source: 'user' })
  await updateWikiEntry(e.id, SCOPE_A, { content: 'b', source: 'user' })
  assert.strictEqual((await listRevisions(e.id, SCOPE_A)).length, 1)
  assert.strictEqual(await deleteWikiEntry(e.id, SCOPE_A), true)
  assert.deepStrictEqual(await listRevisions(e.id, SCOPE_A), [])
})

// ---- applyEdits: surgical oldText/newText replacements ------------------

test('applyEdits: one or several disjoint replacements, all-or-nothing', () => {
  const doc = '# Title\n\nalpha line\nbeta line\ngamma line'
  const one = applyEdits(doc, [{ oldText: 'beta line', newText: 'BETA line' }])
  assert.ok(one.ok)
  assert.strictEqual(one.ok && one.content, '# Title\n\nalpha line\nBETA line\ngamma line')

  const many = applyEdits(doc, [
    { oldText: 'alpha line', newText: '1' },
    { oldText: 'gamma line', newText: '3' },
  ])
  assert.ok(many.ok)
  assert.strictEqual(many.ok && many.content, '# Title\n\n1\nbeta line\n3')

  // an empty newText is a deletion
  const del = applyEdits(doc, [{ oldText: '\nbeta line', newText: '' }])
  assert.ok(del.ok)
  assert.strictEqual(del.ok && del.content, '# Title\n\nalpha line\ngamma line')
})

test('applyEdits: missing, ambiguous or overlapping oldText is a retryable error', () => {
  const doc = 'a X b X c'
  const missing = applyEdits(doc, [{ oldText: 'Y', newText: 'z' }])
  assert.ok(!missing.ok && missing.error.includes('not found'))

  const ambiguous = applyEdits(doc, [{ oldText: 'X', newText: 'Y' }])
  assert.ok(!ambiguous.ok && ambiguous.error.includes('2 places'))

  const overlap = applyEdits(doc, [
    { oldText: 'a X b', newText: '1' },
    { oldText: 'X b', newText: '2' },
  ])
  assert.ok(!overlap.ok && overlap.error.includes('overlaps'))
})

test('applyEdits + updateWikiEntry: the edit lands and the old version is a revision', async () => {
  const e = await createWikiEntry('root', { title: 'Rules', content: 'line one\ntypo here\nline three', source: 'user' })
  const res = applyEdits(e.content, [{ oldText: 'typo here', newText: 'fixed here' }])
  assert.ok(res.ok)
  await updateWikiEntry(e.id, SCOPE_A, { content: res.content, source: 'assistant' })
  assert.strictEqual((await getWikiEntry(e.id, SCOPE_A))?.content, 'line one\nfixed here\nline three')
  assert.strictEqual((await listRevisions(e.id, SCOPE_A))[0].content, 'line one\ntypo here\nline three')
  await deleteWikiEntry(e.id, SCOPE_A)
})

// The entry was read BEFORE the write transaction, so two updates at
// the same time (the user in the wiki view and a tool) each patched the
// same old version: one change was lost, and one revision with it.
test('Two concurrent updates both land, each with its revision', async () => {
  const e = await createWikiEntry('p1', { title: 'Concurrent', content: 'v1', source: 'user' })
  await Promise.all([
    updateWikiEntry(e.id, SCOPE_A, { title: 'Concurrent 2', source: 'user' }),
    updateWikiEntry(e.id, SCOPE_A, { content: 'v2', source: 'assistant' }),
  ])
  const row = await getWikiEntry(e.id, SCOPE_A)
  assert.strictEqual(row?.title, 'Concurrent 2')
  assert.strictEqual(row?.content, 'v2')
  assert.strictEqual((await listRevisions(e.id, SCOPE_A)).length, 2)
})
