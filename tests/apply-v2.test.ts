// Sync V2— apply, on fake-indexeddb.
//   node --test tests/apply-v2.test.ts
// applyV2(peer, opts) → { changeset, report }:
//   * ONE rw transaction: inside it, re-read the local rows of the
//     entities in play (every local project — the merge contract —, the
//     conversations, their messages, the wiki entries and their revisions
//     the peer sent or tombstoned, every tombstone), run merge(local,
//     peer), write the changeset. A write made during the session survives
//     (it is in the re-read);
//   * messages are ADDED (local seq, never the peer's), never duplicated;
//     existing rows keep their seq (no renumbering);
//   * deletes cascade: a conversation takes its messages, a wiki entry its
//     revisions; a deleted entry is never re-imported;
//   * DB only — no store refresh here.
import 'fake-indexeddb/auto'
import test from 'node:test'
import assert from 'node:assert'
import { db } from '../src/lib/db.ts'
import { applyV2 } from '../src/lib/sync/apply-v2.ts'
import type { SyncState } from '../src/lib/sync/merge-v2.ts'
import type { ConversationRow, MessageRow, ProjectRow, WikiRevisionRow, WikiRow } from '../src/lib/db.ts'

const opts = { now: 1_000_000 }
const peerOf = (s: Partial<SyncState>): SyncState =>
  ({ projects: [], conversations: [], messages: [], wiki: [], wikiRevisions: [], tombstones: {}, ...s })
const proj = (id: string, updatedAt: number): ProjectRow => ({ id, name: id, systemPrompt: '', model: 'm', createdAt: 1, updatedAt })
const conv = (id: string, updatedAt: number, extra: Partial<ConversationRow> = {}): ConversationRow =>
  ({ id, projectId: 'root', title: 't', confidential: false, model: 'm', createdAt: 1, updatedAt, ...extra })
const msg = (conversationId: string, mid: string, parentMid: string | null, extra: Partial<MessageRow> = {}): MessageRow =>
  ({ conversationId, mid, parentMid, role: 'user', content: mid, createdAt: 1, ...extra })
const wiki = (id: string, updatedAt: number, extra: Partial<WikiRow> = {}): WikiRow =>
  ({ id, namespace: 'root', title: id, content: 'c', tags: [], source: 'user', createdAt: 1, updatedAt, ...extra })
const rev = (id: string, entryId: string, ts: number): WikiRevisionRow => ({ id, entryId, title: 't', content: id, ts })

async function reset(): Promise<void> {
  await Promise.all([db.projects.clear(), db.conversations.clear(), db.messages.clear(), db.wiki.clear(), db.wikiRevisions.clear(), db.tombstones.clear()])
  await db.projects.add(proj('root', 1))
}
const messagesOf = async (id: string) => db.messages.where('conversationId').equals(id).sortBy('seq')

test('a peer conversation lands whole: row, messages with their parentMid, local seqs', async () => {
  await reset()
  const { report } = await applyV2(peerOf({
    conversations: [conv('c1', 5)],
    messages: [msg('c1', 'u1', null, { seq: 900 }), msg('c1', 'a1', 'u1', { seq: 901, role: 'assistant' })],
  }), opts)
  assert.strictEqual((await db.conversations.get('c1'))?.title, 't')
  const rows = await messagesOf('c1')
  assert.deepStrictEqual(rows.map((r) => [r.mid, r.parentMid]), [['u1', null], ['a1', 'u1']])
  assert.ok(rows.every((r) => r.seq! < 900), 'local seqs, not the peer\'s')
  assert.strictEqual(report.messages, 2)
})

test('applying the same peer state twice adds nothing; existing rows keep their seq', async () => {
  await reset()
  await db.conversations.add(conv('c1', 5))
  await db.messages.add(msg('c1', 'u1', null))
  const before = (await messagesOf('c1')).map((r) => r.seq)
  const peer = peerOf({ conversations: [conv('c1', 5)], messages: [msg('c1', 'u1', null), msg('c1', 'a1', 'u1')] })
  await applyV2(peer, opts)
  await applyV2(peer, opts)
  const rows = await messagesOf('c1')
  assert.deepStrictEqual(rows.map((r) => r.mid), ['u1', 'a1'])
  assert.strictEqual(rows[0].seq, before[0], 'no renumbering')
})

test('a local write newer than the peer\'s row survives (the merge runs on a re-read)', async () => {
  await reset()
  await db.conversations.add(conv('c1', 20, { title: 'Written locally during the session' }))
  await applyV2(peerOf({ conversations: [conv('c1', 10, { title: 'Peer, older' })] }), opts)
  assert.strictEqual((await db.conversations.get('c1'))?.title, 'Written locally during the session')
})

test('a conversation tombstone deletes the row and its messages, and is stored', async () => {
  await reset()
  await db.conversations.add(conv('c1', 5))
  await db.messages.bulkAdd([msg('c1', 'u1', null), msg('c1', 'a1', 'u1')])
  await db.conversations.add(conv('c2', 5))
  await db.messages.add(msg('c2', 'u1', null)) // same mid, another conversation: untouched
  await applyV2(peerOf({ tombstones: { 'conv:c1': 6 } }), opts)
  assert.strictEqual(await db.conversations.get('c1'), undefined)
  assert.deepStrictEqual(await messagesOf('c1'), [])
  assert.strictEqual((await messagesOf('c2')).length, 1)
  assert.strictEqual((await db.tombstones.get('conv:c1'))?.ts, 6)
})

test('A deleted wiki entry takes its revisions, and a stale peer never brings them back', async () => {
  await reset()
  await db.wiki.add(wiki('w1', 5))
  await db.wikiRevisions.bulkAdd([rev('r1', 'w1', 1), rev('r2', 'w1', 2)])
  await applyV2(peerOf({ tombstones: { 'wiki:w1': 6 } }), opts)
  assert.strictEqual(await db.wiki.get('w1'), undefined)
  assert.strictEqual(await db.wikiRevisions.where('entryId').equals('w1').count(), 0)
  // A device that never saw the delete still sends the entry and its revisions.
  await applyV2(peerOf({ wiki: [wiki('w1', 5)], wikiRevisions: [rev('r1', 'w1', 1), rev('r3', 'w1', 3)] }), opts)
  assert.strictEqual(await db.wiki.get('w1'), undefined)
  assert.strictEqual(await db.wikiRevisions.where('entryId').equals('w1').count(), 0)
})

test('a deleted project takes its conversations, their messages and its wiki entries; all tombstoned', async () => {
  await reset()
  await db.projects.add(proj('p1', 5))
  await db.conversations.add(conv('c1', 7, { projectId: 'p1' }))
  await db.messages.add(msg('c1', 'u1', null))
  await db.wiki.add(wiki('w1', 7, { namespace: 'p1' }))
  await applyV2(peerOf({ tombstones: { 'proj:p1': 6 } }), opts)
  assert.strictEqual(await db.projects.get('p1'), undefined)
  assert.strictEqual(await db.conversations.get('c1'), undefined)
  assert.deepStrictEqual(await messagesOf('c1'), [])
  assert.strictEqual(await db.wiki.get('w1'), undefined)
  assert.strictEqual((await db.tombstones.get('conv:c1'))?.ts, 6)
  assert.strictEqual((await db.tombstones.get('wiki:w1'))?.ts, 6)
})

test('every local project is read: an old project tombstone that lost keeps losing', async () => {
  await reset()
  await db.projects.add(proj('p1', 9))
  await db.tombstones.put({ key: 'proj:p1', ts: 6 })
  await db.conversations.add(conv('c1', 5, { projectId: 'p1' }))
  // The peer sends only the conversation (its project is not in play).
  await applyV2(peerOf({ conversations: [conv('c1', 8, { projectId: 'p1', title: 'Newer' })], tombstones: { 'proj:p1': 6 } }), opts)
  assert.ok(await db.projects.get('p1'))
  assert.strictEqual((await db.conversations.get('c1'))?.title, 'Newer')
})

test('wiki revisions: united, then the 10 newest per entry', async () => {
  await reset()
  await db.wiki.add(wiki('w1', 50))
  await db.wikiRevisions.bulkAdd(Array.from({ length: 8 }, (_, i) => rev(`ra${i}`, 'w1', i * 2)))
  await applyV2(peerOf({ wiki: [wiki('w1', 50)], wikiRevisions: Array.from({ length: 8 }, (_, i) => rev(`rb${i}`, 'w1', i * 2 + 1)) }), opts)
  const kept = (await db.wikiRevisions.where('entryId').equals('w1').toArray()).map((r) => r.ts).sort((a, b) => a - b)
  assert.deepStrictEqual(kept, [6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
})

test('nothing in play, nothing written', async () => {
  await reset()
  await db.conversations.add(conv('c1', 5))
  const { changeset } = await applyV2(peerOf({}), opts)
  assert.deepStrictEqual(changeset.conversations, [])
  assert.deepStrictEqual(changeset.deletes.conversations, [])
  assert.ok(await db.conversations.get('c1'))
})
