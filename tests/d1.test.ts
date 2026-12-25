// Three holes in the "deleted" guard:
//  (a) touch() checked contentIds but not `deleted`, and deleteProject
//      left its conversations in contentIds: maybeCompact (fire-and-forget,
//      minutes long) ends with touch(conv) → the conversation row of a
//      deleted project came back next to its tombstone;
//  (b) deleteProject did not abort the stream: a tool already running
//      (wiki_create, …) committed after the delete → an orphan note in a
//      dead namespace through a side door;
//  (c) the RAG worker kept the deleted project's notes until a reload.
//   node --test tests/d1.test.ts
// Same rig as b6.test.ts (fake-indexeddb + real Dexie + pinia + live stub),
// plus a fake Worker to watch what the RAG index is told.
import 'fake-indexeddb/auto'
import { test, after } from 'node:test'
import assert from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'

class StubWorker {
  static created: StubWorker[] = []
  sent: Array<{ type: string; [k: string]: unknown }> = []
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(_url: URL) { StubWorker.created.push(this) }
  postMessage(msg: { type: string; [k: string]: unknown }) { this.sent.push(msg) }
}
globalThis.Worker = StubWorker as unknown as typeof Worker

const { db } = await import('../src/lib/db.ts')
const { useSettingsStore } = await import('../src/stores/settings.ts')
const { useProjectsStore } = await import('../src/stores/projects.ts')
const { useChatStore } = await import('../src/stores/chat.ts')
const { executeToolCall } = await import('../src/lib/tools.ts')
const { registerWikiTools } = await import('../src/lib/wiki-tools.ts')
const { createWikiEntry } = await import('../src/lib/wiki.ts')
const { startRag } = await import('../src/lib/rag/rag.ts')

const STUB = fileURLToPath(new URL('./stub-server.mjs', import.meta.url))
const PORT = 8816
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function startStub(port: number, env: Record<string, string> = {}): Promise<ChildProcess> {
  const p = spawn(process.execPath, [STUB], { env: { ...process.env, PORT: String(port), ...env }, stdio: 'ignore' })
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) return p
    } catch { /* not up yet */ }
    await sleep(100)
  }
  throw new Error(`stub on port ${port} never came up`)
}

setActivePinia(createPinia())
// A slow stream: a turn would still be running long after the delete.
const stub = await startStub(PORT, { STREAM_DELAY_MS: '400' })
after(() => stub.kill())
await useSettingsStore().update({ endpointUrl: `http://127.0.0.1:${PORT}`, apiKey: 'k', chatModel: 'stub-chat-model' })
registerWikiTools()
const chat = useChatStore()
const projects = useProjectsStore()
await chat.init()
startRag()
const worker = StubWorker.created[0]

test('D-1 (a): a late touch() of a deleted project\'s conversation writes nothing', async () => {
  const project = (await projects.createProject('doomed a'))!
  projects.setActive(project.id)
  const conv = await chat.createConversation()
  await chat.sendMessage('a question that finishes')
  assert.ok(await db.conversations.get(conv.id), 'the conversation has its row')
  const live = chat.conversations.find((c) => c.id === conv.id)!
  await projects.deleteProject(project.id)
  // What maybeCompact does when it finally ends, minutes later.
  chat.touch(live)
  await sleep(50)
  assert.strictEqual(await db.conversations.get(conv.id), undefined, 'the conversation row came back')
})

test('D-1 (b): deleting the active project stops its turn', async () => {
  const project = (await projects.createProject('doomed b'))!
  projects.setActive(project.id)
  await chat.createConversation()
  const done = chat.sendMessage('a long answer, please')
  await sleep(300) // streaming now (one chunk every 400 ms)
  assert.strictEqual(chat.isStreaming, true)
  const t0 = Date.now()
  await projects.deleteProject(project.id)
  await done
  assert.ok(Date.now() - t0 < 1000, `the turn was not stopped (ended after ${Date.now() - t0} ms)`)
  assert.strictEqual(chat.isStreaming, false)
})

test('D-1 (b): a wiki write for a project that no longer exists is refused', async () => {
  const project = (await projects.createProject('doomed b2'))!
  await projects.deleteProject(project.id)
  const ctx = { projectId: project.id, signal: new AbortController().signal }
  const r = await executeToolCall({ id: 'x', name: 'wiki_create', arguments: JSON.stringify({ title: 'Orphan', content: 'x' }) }, ctx)
  assert.doesNotMatch(r, /Note created/)
  assert.strictEqual((await db.wiki.where('namespace').equals(project.id).toArray()).length, 0, 'an orphan note in a dead namespace')
})

test('D-1 (c): the RAG index forgets a deleted project\'s notes', async () => {
  const project = (await projects.createProject('doomed c'))!
  const note = await createWikiEntry(project.id, { title: 'Doomed note', content: 'x', source: 'user' })
  const before = worker.sent.length
  await projects.deleteProject(project.id)
  await sleep(50)
  const told = worker.sent.slice(before)
  const removed = told.some((m) => m.type === 'remove' && m.id === note.id)
  const resynced = told.some((m) => m.type === 'sync' && !(m.entries as Array<{ id: string }>).some((e) => e.id === note.id))
  assert.ok(removed || resynced, `the worker still holds the note (told: ${told.map((m) => m.type).join(', ') || 'nothing'})`)
})
