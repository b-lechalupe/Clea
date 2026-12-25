// Sync V2— the store refresh after an apply, in place.
//   node --test tests/sync-refresh.test.ts
// applyV2 commits, then (when a Pinia is active) refreshes the stores from
// its changeset — never setActive(), never a reassigned array:
//   * projects and conversations are patched in place (same objects);
//   * the open conversation: untouched messages keep their objects; a
//     message continuing the SHOWN path is appended; a message on another
//     branch changes nothing on screen, only the sibling count;
//   * while a stream runs in the open conversation the patch is queued and
//     applied when the stream ends (flushSyncPatch);
//   * the open conversation deleted by the peer → a fresh conversation;
//     the active project deleted → root.
import 'fake-indexeddb/auto'
import test from 'node:test'
import assert from 'node:assert'
import { createPinia, setActivePinia } from 'pinia'
import { db, type ConversationRow, type MessageRow, type ProjectRow } from '../src/lib/db.ts'
import { applyV2 } from '../src/lib/sync/apply-v2.ts'
import type { SyncState } from '../src/lib/sync/merge-v2.ts'
import { useChatStore } from '../src/stores/chat.ts'
import { useProjectsStore } from '../src/stores/projects.ts'

const opts = { now: 1_000_000 }
const peerOf = (s: Partial<SyncState>): SyncState =>
  ({ projects: [], conversations: [], messages: [], wiki: [], wikiRevisions: [], tombstones: {}, ...s })
const proj = (id: string, updatedAt: number, name = id): ProjectRow => ({ id, name, systemPrompt: '', model: 'm', createdAt: 1, updatedAt })
const conv = (id: string, updatedAt: number, extra: Partial<ConversationRow> = {}): ConversationRow =>
  ({ id, projectId: 'root', title: 't', confidential: false, model: 'm', createdAt: 1, updatedAt, ...extra })
const msg = (conversationId: string, mid: string, parentMid: string | null, createdAt: number, role: 'user' | 'assistant' = 'user'): MessageRow =>
  ({ conversationId, mid, parentMid, role, content: `text ${mid}`, createdAt })

/** c1 open: u1 a1 u2 a2 (one branch). c2 exists, closed. */
async function open() {
  await Promise.all([db.projects.clear(), db.conversations.clear(), db.messages.clear(), db.wiki.clear(), db.wikiRevisions.clear(), db.tombstones.clear()])
  await db.projects.bulkAdd([proj('root', 1), proj('p1', 1, 'Studio')])
  await db.conversations.bulkAdd([conv('c1', 10, { title: 'Open one' }), conv('c2', 5, { title: 'Other' })])
  await db.messages.bulkAdd([
    msg('c1', 'u1', null, 1), msg('c1', 'a1', 'u1', 2, 'assistant'),
    msg('c1', 'u2', 'a1', 3), msg('c1', 'a2', 'u2', 4, 'assistant'),
    msg('c2', 'x1', null, 1),
  ])
  setActivePinia(createPinia())
  const chat = useChatStore()
  await chat.init()
  await chat.setActive('c1')
  return chat
}
const shown = (chat: ReturnType<typeof useChatStore>) => chat.messages.map((m) => m.mid)

test('a sync that changes nothing keeps every object of the open conversation', async () => {
  const chat = await open()
  const [list, msgs, first, c1] = [chat.conversations, chat.messages, chat.messages[0], chat.conversations.find((c) => c.id === 'c1')]
  await applyV2(peerOf({ conversations: [conv('c1', 10, { title: 'Open one' })] }), opts)
  assert.strictEqual(chat.activeId, 'c1')
  assert.strictEqual(chat.conversations, list, 'the list is not reassigned')
  assert.strictEqual(chat.conversations.find((c) => c.id === 'c1'), c1, 'the row object is kept')
  assert.strictEqual(chat.messages, msgs, 'the shown path is not reassigned')
  assert.strictEqual(chat.messages[0], first, 'messages keep their objects')
})

test('a message continuing the shown path is appended; the others keep their objects', async () => {
  const chat = await open()
  const first = chat.messages[0]
  await applyV2(peerOf({ conversations: [conv('c1', 20)], messages: [msg('c1', 'u3', 'a2', 20)] }), opts)
  assert.deepStrictEqual(shown(chat), ['u1', 'a1', 'u2', 'a2', 'u3'])
  assert.strictEqual(chat.messages[0], first)
  assert.strictEqual(chat.messages.at(-1)?.content, 'text u3')
  assert.strictEqual(chat.messages.at(-1)?.parentMid, 'a2')
})

test('a message on another branch changes nothing on screen, only the sibling count', async () => {
  const chat = await open()
  const msgs = chat.messages
  // The other device edited the second question: a newer sibling of u2.
  await applyV2(peerOf({ conversations: [conv('c1', 20)], messages: [msg('c1', 'u2b', 'a1', 20), msg('c1', 'a2b', 'u2b', 21, 'assistant')] }), opts)
  assert.strictEqual(chat.messages, msgs)
  assert.deepStrictEqual(shown(chat), ['u1', 'a1', 'u2', 'a2'], 'the reader stays on their branch')
  assert.deepStrictEqual(chat.versionsOf('u2'), { index: 0, count: 2 })
  // Next opening: the newest branch.
  await chat.setActive('c1')
  assert.deepStrictEqual(shown(chat), ['u1', 'a1', 'u2b', 'a2b'])
})

test('conversation rows are patched in place; a new one is listed; a closed one deleted leaves the list', async () => {
  const chat = await open()
  const c1 = chat.conversations.find((c) => c.id === 'c1')!
  await applyV2(peerOf({
    conversations: [conv('c1', 30, { title: 'Renamed on the phone' }), conv('c3', 25, { title: 'New on the phone' })],
    messages: [msg('c3', 'n1', null, 25)],
    tombstones: { 'conv:c2': 40 },
  }), opts)
  assert.strictEqual(chat.conversations.find((c) => c.id === 'c1'), c1, 'same object')
  assert.strictEqual(c1.title, 'Renamed on the phone')
  assert.ok(chat.conversations.some((c) => c.id === 'c3'), 'the new conversation is listed')
  assert.ok(chat.contentIds.has('c3'), 'and shown in the menu')
  assert.ok(!chat.conversations.some((c) => c.id === 'c2'))
  assert.strictEqual(chat.activeId, 'c1')
  const listed = chat.conversations.filter((c) => chat.contentIds.has(c.id)).map((c) => c.id)
  assert.deepStrictEqual(listed, ['c1', 'c3'], 'sorted by updatedAt, newest first')
})

test('the open conversation deleted on the other device: a fresh conversation opens', async () => {
  const chat = await open()
  await applyV2(peerOf({ tombstones: { 'conv:c1': 40 } }), opts)
  assert.notStrictEqual(chat.activeId, 'c1')
  assert.ok(!chat.conversations.some((c) => c.id === 'c1'))
  assert.deepStrictEqual(chat.messages, [])
})

test('projects patched in place; the active project deleted falls back to root', async () => {
  const chat = await open()
  const projects = useProjectsStore()
  const root = projects.projects.find((p) => p.id === 'root')!
  projects.setActive('p1')
  await applyV2(peerOf({ projects: [proj('root', 50, 'Clea renamed')], tombstones: { 'proj:p1': 60 } }), opts)
  assert.strictEqual(projects.projects.find((p) => p.id === 'root'), root, 'same object')
  assert.strictEqual(root.name, 'Clea renamed')
  assert.ok(!projects.projects.some((p) => p.id === 'p1'))
  assert.strictEqual(projects.activeId, 'root')
  assert.ok(chat.activeId, 'a conversation is open')
})

test('while a stream runs in the open conversation, the patch waits for its end', async () => {
  const chat = await open()
  chat.isStreaming = true
  await applyV2(peerOf({ conversations: [conv('c1', 20)], messages: [msg('c1', 'u3', 'a2', 20)] }), opts)
  assert.deepStrictEqual(shown(chat), ['u1', 'a1', 'u2', 'a2'], 'nothing moves during the stream')
  chat.isStreaming = false
  chat.flushSyncPatch()
  assert.deepStrictEqual(shown(chat), ['u1', 'a1', 'u2', 'a2', 'u3'])
})
