// Sync V2— DB v7 for conversation trees.
//   node --test tests/db-v7.test.ts
// Scope of v7, kept small on purpose:
//   * messages keep their `++seq` primary key (local insertion order; no
//     table rebuild) and gain a `[conversationId+mid]` index — the message
//     identity of Sync V2 — plus a non-indexed `parentMid`;
//   * the upgrade turns every existing conversation into a one-branch tree:
//     each message's parent is the previous message of the same
//     conversation in seq order, the first one has `parentMid: null`;
//   * the three compaction fields become one map, `checkpoints`, keyed by
//     the anchor mid: { [compactedThroughMid]: { text, atMid } }.
//     The old fields stay on the row until the store switches.
// The upgrade is cheap and keeps the user's data (the "start empty" fallback
// was only needed if the primary key had to change).
import 'fake-indexeddb/auto'
import test from 'node:test'
import assert from 'node:assert'
import Dexie from 'dexie'

// A v6 database, exactly as the app ships it today.
const old = new Dexie('clea')
old.version(1).stores({ kv: 'key' })
old.version(2).stores({ projects: 'id, createdAt', conversations: 'id, projectId, updatedAt', messages: '++seq, conversationId, createdAt' })
old.version(3).stores({ tombstones: 'key' })
old.version(4).stores({ pairings: 'peerDeviceId' })
old.version(5).stores({ messages: '++seq, conversationId, createdAt, mid' })
old.version(6).stores({ wiki: 'id, namespace, updatedAt', wikiRevisions: 'id, entryId' })

const msg = (conversationId: string, mid: string, createdAt: number, role: 'user' | 'assistant' = 'user') =>
  ({ conversationId, mid, role, content: mid, createdAt })

await old.open()
await old.table('conversations').bulkAdd([
  { id: 'A', projectId: 'root', title: 'a', confidential: false, model: '', createdAt: 1, updatedAt: 1,
    checkpoint: 'summary of A', compactedThroughMid: 'a2', compactedAtMid: 'a4' },
  { id: 'B', projectId: 'root', title: 'b', confidential: false, model: '', createdAt: 2, updatedAt: 2,
    checkpoint: 'summary of B', compactedThroughMid: 'b1' },
  { id: 'C', projectId: 'root', title: 'c', confidential: false, model: '', createdAt: 3, updatedAt: 3 },
])
// Interleaved on purpose: seq order is global, the chain is per conversation.
await old.table('messages').bulkAdd([
  msg('A', 'a1', 10), msg('B', 'b1', 11), msg('A', 'a2', 12, 'assistant'),
  msg('B', 'b2', 13, 'assistant'), msg('A', 'a3', 14), msg('A', 'a4', 15, 'assistant'),
])
old.close()

// Now the app's own module opens the same database at v7.
const { db } = await import('../src/lib/db.ts')
await db.open()

const parents = async (conv: string) =>
  (await db.messages.where('conversationId').equals(conv).sortBy('seq')).map((r) => [r.mid, r.parentMid])

test('v7 is the current version', () => {
  assert.strictEqual(db.verno, 7)
})

test('the upgrade chains each conversation in seq order; the first message has parentMid null', async () => {
  assert.deepStrictEqual(await parents('A'), [['a1', null], ['a2', 'a1'], ['a3', 'a2'], ['a4', 'a3']])
  assert.deepStrictEqual(await parents('B'), [['b1', null], ['b2', 'b1']])
})

test('messages are addressable by [conversationId+mid]', async () => {
  const r = await db.messages.where('[conversationId+mid]').equals(['A', 'a3']).first()
  assert.strictEqual(r?.content, 'a3')
  assert.strictEqual(await db.messages.where('[conversationId+mid]').equals(['B', 'a3']).count(), 0)
})

test('the compaction fields become one checkpoints map keyed by the anchor', async () => {
  const a = await db.conversations.get('A')
  assert.deepStrictEqual(a?.checkpoints, { a2: { text: 'summary of A', atMid: 'a4' } })
  const b = await db.conversations.get('B')
  assert.deepStrictEqual(b?.checkpoints, { b1: { text: 'summary of B', atMid: 'b1' } }, 'no compactedAtMid: the chip sits at the anchor')
  const c = await db.conversations.get('C')
  assert.strictEqual(c?.checkpoints, undefined, 'a conversation never compressed gets no map')
})

test('a new message row accepts a parentMid and is found by its compound key', async () => {
  await db.messages.add({ conversationId: 'C', mid: 'c1', parentMid: null, role: 'user', content: 'hi', createdAt: 20 })
  await db.messages.add({ conversationId: 'C', mid: 'c2', parentMid: 'c1', role: 'assistant', content: 'yo', createdAt: 21 })
  const r = await db.messages.where('[conversationId+mid]').equals(['C', 'c2']).first()
  assert.strictEqual(r?.parentMid, 'c1')
})
