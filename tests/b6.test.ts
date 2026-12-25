// Deleting a conversation (or its project) while a stream is in
// flight must not bring it back: the aborted stream's finally still runs
// and, before the fix, re-added the assistant message AND the title put
// resurrected the conversation row next to its own tombstone (live +
// tombstone for the same id would then ride the next sync).
//   node --test tests/b6.test.ts
// Same rig as b11.test.ts (fake-indexeddb + real Dexie + pinia + live stub).
import 'fake-indexeddb/auto'
import { test, after } from 'node:test'
import assert from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'

import { db } from '../src/lib/db.ts'
import { useSettingsStore } from '../src/stores/settings.ts'
import { useProjectsStore } from '../src/stores/projects.ts'
import { useChatStore } from '../src/stores/chat.ts'

const STUB = fileURLToPath(new URL('./stub-server.mjs', import.meta.url))
const PORT = 8818
const sleep = (ms: number) => new Promise((r) => setTimeout(r, 100))

async function startStub(port: number): Promise<ChildProcess> {
  const p = spawn(process.execPath, [STUB], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' })
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) return p
    } catch {
      /* not up yet */
    }
    await sleep(100)
  }
  throw new Error(`stub on port ${port} never came up`)
}

setActivePinia(createPinia())
const stub = await startStub(PORT)
after(() => stub.kill())

await useSettingsStore().update({
  endpointUrl: `http://127.0.0.1:${PORT}`,
  apiKey: 'k',
  chatModel: 'stub-chat-model',
})
const chat = useChatStore()
const projects = useProjectsStore()
await chat.init()

/** The delete left a tombstone AND no live row or messages behind. */
async function assertTombstonedAndGone(id: string): Promise<void> {
  assert.strictEqual(await db.conversations.get(id), undefined, 'conversation row came back')
  assert.equal((await db.messages.where('conversationId').equals(id).toArray()).length, 0, 'messages of a deleted conversation came back')
  assert.ok((await db.tombstones.toArray()).some((t) => t.key === `conv:${id}`), 'the conv tombstone is still there')
  assert.ok(!chat.visibleConversations.some((c) => c.id === id), 'conversation is back in the sidebar')
}

test('Deleting the active conversation mid-stream keeps it gone', async () => {
  const conv = await chat.createConversation()
  const done = chat.sendMessage('question that dies mid-flight')
  // The delete lands while the turn is in its DB round-trips / streaming:
  // it aborts the stream, but the stream's finally still runs afterwards.
  await chat.deleteConversation(conv.id)
  await done

  await assertTombstonedAndGone(conv.id)
  assert.ok(!chat.conversations.some((c) => c.id === conv.id), 'conversation is back in the session list')
})

test('Deleting the active project mid-stream keeps its conversation gone', async () => {
  const project = await projects.createProject('doomed project')
  assert.ok(project)
  projects.setActive(project.id)
  const conv = await chat.createConversation()
  const done = chat.sendMessage('another question that dies mid-flight')
  // Unlike deleteConversation, deleteProject does NOT abort the stream —
  // it runs to the end, then its finally must see the guard.
  await projects.deleteProject(project.id)
  await done

  await assertTombstonedAndGone(conv.id)
  assert.strictEqual(await db.projects.get(project.id), undefined)
})
