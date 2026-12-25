// Sync V2, unit 5d — conv_read / conv_search on conversation trees
//.
//   node --test tests/conv-tools-tree.test.ts
// conv_read(id, last_n?, branch?) reads the DEFAULT branch (the one holding
// the newest message) unless `branch` names another. With more than one
// branch, ONE header line follows the title line:
//   `2 branches, showing the newest. Others: <id> (splits at message N: "<first words>")`
// A branch id = the first 8 characters of its leaf mid; N = the position,
// in that branch, of its first message not on the shown branch (1-based,
// counting the messages conv_read lists). Others are listed oldest leaf
// first. A single branch prints exactly today's output (no header).
// conv_search scans every message and prefers a snippet from the default
// branch.
import 'fake-indexeddb/auto'
import test from 'node:test'
import assert from 'node:assert'
import { createPinia, setActivePinia } from 'pinia'

import { db, uid, type MessageRow } from '../src/lib/db.ts'
import { executeToolCall, toolDefinitions } from '../src/lib/tools.ts'
import { registerConvTools } from '../src/lib/conv-tools.ts'
import { useProjectsStore } from '../src/stores/projects.ts'

setActivePinia(createPinia())
registerConvTools()

const ctx = { projectId: 'p1', signal: new AbortController().signal }
const call = (name: string, args: Record<string, unknown>) =>
  executeToolCall({ id: uid(), name, arguments: JSON.stringify(args) }, ctx)

const m = (conversationId: string, mid: string, parentMid: string | null, role: 'user' | 'assistant', content: string, createdAt: number): MessageRow =>
  ({ conversationId, mid, parentMid, role, content, createdAt })

/** The garden party, two branches:
 *   u1 ── a1 ── u2 (grill) ── a2
 *            └─ u2b (lasagna) ── a2b      ← newest: the default branch */
function garden(conv: string): MessageRow[] {
  return [
    m(conv, 'u1aaaaaaaa', null, 'user', 'Planning the garden party', 1),
    m(conv, 'a1aaaaaaaa', 'u1aaaaaaaa', 'assistant', 'Sure, let us plan it.', 2),
    m(conv, 'u2grill000', 'a1aaaaaaaa', 'user', 'Should we grill sausages?', 3),
    m(conv, 'a2grill000', 'u2grill000', 'assistant', 'Grilling sausages works well.', 4),
    m(conv, 'u2lasagna0', 'a1aaaaaaaa', 'user', 'Should we serve a vegetarian lasagna?', 5),
    m(conv, 'a2lasagna0', 'u2lasagna0', 'assistant', 'Lasagna is a great main dish.', 6),
  ]
}

const conv = (id: string, title: string) =>
  ({ id, projectId: 'p1', title, confidential: false, model: '', createdAt: 1, updatedAt: 10 })

test.before(async () => {
  const projects = [
    { id: 'root', name: 'Clea', systemPrompt: '', model: '', createdAt: 1, updatedAt: 1 },
    { id: 'p1', name: 'Studio', systemPrompt: '', model: '', createdAt: 2, updatedAt: 2 },
  ]
  for (const p of projects) await db.projects.add(p)
  const store = useProjectsStore()
  store.projects = [...projects]
  store.activeId = 'p1'

  await db.conversations.bulkAdd([conv('linear', 'Linear talk'), conv('garden', 'Garden party'), conv('three', 'Three ways')])
  await db.messages.bulkAdd([
    m('linear', 'l1', null, 'user', 'Hello there', 1),
    m('linear', 'l2', 'l1', 'assistant', 'Hi, how can I help?', 2),
    ...garden('garden'),
    // Same tree plus a third version of the FIRST answer, now the newest.
    ...garden('three'),
    m('three', 'a1cccccccc', 'u1aaaaaaaa', 'assistant', 'A short reply.', 7),
  ])
})

test('a single branch: exactly today\'s output, no header', async () => {
  const r = await call('conv_read', { id: 'linear' })
  assert.strictEqual(r, 'Conversation "Linear talk" — ' + r.split(' — ')[1].split('\n')[0] + '\n\n[user] Hello there\n\n[assistant] Hi, how can I help?')
  assert.doesNotMatch(r, /branch/)
})

test('two branches: the newest is shown, one header line names the other', async () => {
  const r = await call('conv_read', { id: 'garden' })
  const lines = r.split('\n')
  assert.match(lines[0], /^Conversation "Garden party"/)
  assert.strictEqual(lines[1], '2 branches, showing the newest. Others: a2grill0 (splits at message 3: "Should we grill sausages?")')
  assert.match(r, /lasagna/)
  assert.doesNotMatch(r, /\[user\] Should we grill/)
})

test('branch: reads the named branch; the header then names the newest one', async () => {
  const r = await call('conv_read', { id: 'garden', branch: 'a2grill0' })
  const lines = r.split('\n')
  assert.strictEqual(lines[1], '2 branches, showing a2grill0. Others: a2lasagn (splits at message 3: "Should we serve a vegetarian lasagna?")')
  assert.match(r, /\[user\] Should we grill sausages\?/)
  assert.doesNotMatch(r, /\[user\] Should we serve/)
})

test('an unknown branch is an error the model can read', async () => {
  assert.strictEqual(await call('conv_read', { id: 'garden', branch: 'nope1234' }), 'No such branch in this conversation.')
})

test('last_n keeps the tail of the shown branch, header kept', async () => {
  const r = await call('conv_read', { id: 'garden', last_n: 1 })
  assert.match(r.split('\n')[1], /^2 branches/)
  assert.match(r, /\[assistant\] Lasagna is a great main dish\./)
  assert.doesNotMatch(r, /\[user\]/)
})

test('three branches: the others listed oldest leaf first', async () => {
  const r = await call('conv_read', { id: 'three' })
  assert.strictEqual(
    r.split('\n')[1],
    '3 branches, showing the newest. Others: ' +
      'a2grill0 (splits at message 2: "Sure, let us plan it."), ' +
      'a2lasagn (splits at message 2: "Sure, let us plan it.")',
  )
  assert.match(r, /\[assistant\] A short reply\./)
})

test('the schema offers an optional branch parameter', () => {
  const def = toolDefinitions().find((d) => d.name === 'conv_read')!
  const params = def.parameters as { properties: Record<string, unknown>; required?: string[] }
  assert.ok(params.properties.branch, 'branch is declared')
  assert.deepStrictEqual(params.required, ['id'])
})

test('conv_search: every message is searched, the snippet prefers the default branch', async () => {
  // "should" is in both versions of the second question: the snippet comes
  // from the default branch (lasagna), not from the older one.
  const r = await call('conv_search', { query: 'should' })
  const line = r.split('\n').findIndex((l) => l.includes('[garden]'))
  assert.ok(line >= 0, 'found')
  assert.match(r.split('\n')[line + 1], /lasagna/)
  // A word only on the other branch still finds the conversation.
  assert.match(await call('conv_search', { query: 'sausages' }), /\[garden\]/)
})
