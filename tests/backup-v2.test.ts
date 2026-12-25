// Sync V2— the backup on V2, on
// fake-indexeddb.
//   node --test tests/backup-v2.test.ts
//   * exportBackup: `{app: 'clea', version: 2, exportedAt, state}` — state
//     is captureV2(), every branch included, and the shared settings WITHOUT
//     their keys (secrets sync between paired devices only, never in
//     a file);
//   * importBackup merges through applyV2: a re-import is a no-op;
//   * a V1 archive (version 1, `snapshot`) is refused with a readable
//     error (KISS, no converter); a file that is not a backup too.
import 'fake-indexeddb/auto'
import test from 'node:test'
import assert from 'node:assert'
import { db, kvSet } from '../src/lib/db.ts'
import { exportBackup, importBackup, parseBackup } from '../src/lib/backup.ts'
import { emptyShared, sharedFromSettings } from '../src/lib/sync/shared.ts'
import { defaultSettings } from '../src/stores/settings.ts'

async function seed(): Promise<void> {
  await Promise.all([db.projects.clear(), db.conversations.clear(), db.messages.clear(), db.wiki.clear(), db.tombstones.clear()])
  await db.projects.add({ id: 'root', name: 'Clea', systemPrompt: '', model: 'm', createdAt: 1, updatedAt: 1 })
  await db.conversations.add({ id: 'c1', projectId: 'root', title: 'Garden', confidential: false, model: 'm', createdAt: 1, updatedAt: 5 })
  await db.messages.bulkAdd([
    { conversationId: 'c1', mid: 'u1', parentMid: null, role: 'user', content: 'hello', createdAt: 1 },
    { conversationId: 'c1', mid: 'a1', parentMid: 'u1', role: 'assistant', content: 'hi', createdAt: 2 },
    { conversationId: 'c1', mid: 'a1b', parentMid: 'u1', role: 'assistant', content: 'hi again', createdAt: 3 },
  ])
  await kvSet('shared', sharedFromSettings(emptyShared(), {
    ...structuredClone(defaultSettings), language: 'fr', chatModel: 'qwen', apiKey: 'sk-SECRET-chat',
    webSearch: { ...defaultSettings.webSearch, mode: 'self', apiKey: 'pplx-SECRET', selfKey: 'searx-SECRET' },
  }, 100, 'Laptop'))
}

test('export: version 2, every branch, the shared settings without any key', async () => {
  await seed()
  const text = await exportBackup()
  const file = JSON.parse(text)
  assert.strictEqual(file.app, 'clea')
  assert.strictEqual(file.version, 2)
  assert.deepStrictEqual(file.state.messages.map((m: { mid: string }) => m.mid).sort(), ['a1', 'a1b', 'u1'])
  assert.strictEqual(file.state.settings.fields.language.v, 'fr')
  assert.doesNotMatch(text, /SECRET/, 'no key material in the file')
  assert.ok(!('chatKey' in file.state.settings.fields))
})

test('import: a re-import of your own archive changes nothing; a fresh profile gets everything', async () => {
  await seed()
  const text = await exportBackup()
  const before = await db.messages.count()
  await importBackup(text)
  assert.strictEqual(await db.messages.count(), before)
  assert.strictEqual(await db.conversations.count(), 1)
  await Promise.all([db.conversations.clear(), db.messages.clear()])
  await importBackup(text)
  assert.deepStrictEqual((await db.messages.toArray()).map((m) => m.mid).sort(), ['a1', 'a1b', 'u1'])
  assert.strictEqual((await db.conversations.get('c1'))?.title, 'Garden')
})

test('a V1 archive and a non-backup are refused with a readable error', () => {
  const v1 = JSON.stringify({ app: 'clea', version: 1, exportedAt: 1, snapshot: { projects: [], conversations: [], messages: [], wiki: [], tombstones: {} } })
  assert.throws(() => parseBackup (v1), (e: Error) => typeof e.message === 'string' && e.message.length > 0 && !/undefined/.test(e.message))
  assert.throws(() => parseBackup('{"hello": 1}'))
  assert.throws(() => parseBackup('not json'))
})
