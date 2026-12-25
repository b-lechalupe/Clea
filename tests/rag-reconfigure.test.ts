// Settings changes take effect without a reload: reconfigureRag
// boots RAG when it never started (first-run gate) and re-sends the
// embeddings endpoint + re-derives the vector backlog when the worker
// already runs.
//   node --test tests/rag-reconfigure.test.ts
// Same rig as reembed.test.ts, plus a fake Worker: the real one is a
// browser artifact, and we only care about the messages the main thread
// posts and the DB rows the flush writes.
import 'fake-indexeddb/auto'
import { test, after } from 'node:test'
import assert from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'

import { db } from '../src/lib/db.ts'
import { createWikiEntry } from '../src/lib/wiki.ts'
import { reconfigureRag } from '../src/lib/rag/rag.ts'
import { useSettingsStore } from '../src/stores/settings.ts'

const STUB = fileURLToPath(new URL('./stub-server.mjs', import.meta.url))
const PORT = 8812
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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

class StubWorker {
  static created: StubWorker[] = []
  sent: Array<{ type: string; [k: string]: unknown }> = []
  onmessage: ((ev: MessageEvent) => void) | null = null
  constructor(_url: URL) {
    StubWorker.created.push(this)
  }
  postMessage(msg: { type: string; [k: string]: unknown }) {
    this.sent.push(msg)
  }
}
globalThis.Worker = StubWorker as unknown as typeof Worker

setActivePinia(createPinia())
const stub = await startStub(PORT)
// The spawned child keeps the event loop alive until it exits.
after(() => stub.kill())

const settings = useSettingsStore()
await settings.update({ endpointUrl: `http://127.0.0.1:${PORT}`, embeddingsModel: 'model-a' })

async function waitFor(fn: () => Promise<boolean>, what: string): Promise<void> {
  const t0 = Date.now()
  while (Date.now() - t0 < 5000) {
    if (await fn()) return
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

test('reconfigureRag: first-run gate boots RAG with the current settings', async () => {
  const a = await createWikiEntry('root', { title: 'Alpha', content: 'first note', source: 'user' })

  reconfigureRag()

  assert.strictEqual(StubWorker.created.length, 1, 'one worker started')
  const w = StubWorker.created[0]
  const init = w.sent.find((m) => m.type === 'init')
  assert.ok(init, 'init posted')
  assert.strictEqual((init.endpoint as { model: string }).model, 'model-a')

  // startRag also flushed the backlog: the fresh note gets its vector
  // without any explicit ensurePendingEmbeddings call.
  await waitFor(
    async () => (await db.wiki.get(a.id)).embedding?.model === 'model-a',
    `entry ${a.id} embedded`,
  )
})

test('reconfigureRag: a model change re-sends init and re-embeds', async () => {
  const rows = await db.wiki.toArray()
  assert.ok(rows.length > 0)
  await waitFor(
    async () => (await db.wiki.toArray()).every((r) => r.embedding?.model === 'model-a'),
    'all entries on model-a',
  )

  await settings.update({ embeddingsModel: 'model-b' })
  reconfigureRag()

  const w = StubWorker.created[0]
  const inits = w.sent.filter((m) => m.type === 'init')
  assert.strictEqual(inits.length, 2, 'second init posted to the same worker')
  assert.strictEqual((inits[1].endpoint as { model: string }).model, 'model-b')

  await waitFor(
    async () => (await db.wiki.toArray()).every((r) => r.embedding?.model === 'model-b'),
    'all entries re-embedded on model-b',
  )
})
