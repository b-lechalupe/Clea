// RAG search replies are matched to their request by id, not by
// arrival order. The worker awaits the query embedding, so two concurrent
// searches (the wiki's search box and a tool) can finish in the other
// order, and each caller used to get the other's results. And since then a
// worker `error` rejected EVERY pending search, so one failing search
// failed the unrelated ones too.
//   node --test tests/rag-b15.test.ts
// Main side: the same fake-Worker rig as rag-b3.test.ts. Worker side: the
// real worker.ts, loaded with a fake `self`.
import 'fake-indexeddb/auto'
import { test } from 'node:test'
import assert from 'node:assert'
import { createPinia, setActivePinia } from 'pinia'

import { startRag, searchWiki } from '../src/lib/rag/rag.ts'
import { useSettingsStore } from '../src/stores/settings.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

class StubWorker {
  static created: StubWorker[] = []
  sent: Array<{ type: string; [k: string]: unknown }> = []
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(_url: URL) { StubWorker.created.push(this) }
  postMessage(msg: { type: string; [k: string]: unknown }) { this.sent.push(msg) }
}
globalThis.Worker = StubWorker as unknown as typeof Worker

setActivePinia(createPinia())
await useSettingsStore().update({ endpointUrl: 'http://127.0.0.1:1' })
startRag()
const w = StubWorker.created[0]
const reply = (data: unknown) => w.onmessage?.({ data } as MessageEvent)
const searches = () => w.sent.filter((m) => m.type === 'search')
const hit = (id: string) => ({ id, title: id, snippet: '', namespace: 'root', score: 1 })

test('Each search gets its own results, whatever the reply order', async () => {
  const p1 = searchWiki('first', 5, ['root'])
  const p2 = searchWiki('second', 5, ['root'])
  await sleep(50)
  const [s1, s2] = searches().slice(-2)
  assert.ok(s1.id !== undefined && s2.id !== undefined && s1.id !== s2.id, 'each request carries its own id')
  reply({ type: 'results', id: s2.id, hits: [hit('for-second')] }) // the second finishes first
  reply({ type: 'results', id: s1.id, hits: [hit('for-first')] })
  assert.deepStrictEqual((await p1).map((h) => h.id), ['for-first'])
  assert.deepStrictEqual((await p2).map((h) => h.id), ['for-second'])
})

test('An error for one search rejects that one only', async () => {
  const p1 = searchWiki('fails', 5, ['root'])
  const p2 = searchWiki('works', 5, ['root'])
  await sleep(50)
  const [s1, s2] = searches().slice(-2)
  reply({ type: 'error', id: s1.id, message: 'boom' })
  await assert.rejects(p1, /boom/)
  reply({ type: 'results', id: s2.id, hits: [hit('ok')] })
  assert.deepStrictEqual((await p2).map((h) => h.id), ['ok'])
})

test('An error without an id (the worker itself) still settles every search', async () => {
  const p1 = searchWiki('a', 5, ['root'])
  const p2 = searchWiki('b', 5, ['root'])
  await sleep(50)
  reply({ type: 'error', message: 'worker down' })
  await assert.rejects(p1, /worker down/)
  await assert.rejects(p2, /worker down/)
})

test('The worker answers with the request id (results and error)', async () => {
  const posted: Array<Record<string, unknown>> = []
  const fakeSelf = { onmessage: null as ((ev: MessageEvent) => void) | null, postMessage: (m: Record<string, unknown>) => { posted.push(m) } }
  const realSelf = (globalThis as { self?: unknown }).self
  ;(globalThis as { self?: unknown }).self = fakeSelf
  await import('../src/lib/rag/worker.ts')
  ;(globalThis as { self?: unknown }).self = realSelf
  const send = async (data: unknown) => { await fakeSelf.onmessage?.({ data } as MessageEvent) }
  await send({ type: 'sync', entries: [{ id: 'e1', namespace: 'root', title: 'Copper', content: 'price of copper', tags: [] }] })
  await send({ type: 'search', id: 7, query: 'copper', k: 5, namespaces: ['root'] })
  assert.strictEqual(posted.at(-1)?.type, 'results')
  assert.strictEqual(posted.at(-1)?.id, 7)
  await send({ type: 'search', id: 8, query: 'copper', k: 5 }) // no namespaces: the search throws
  assert.strictEqual(posted.at(-1)?.type, 'error')
  assert.strictEqual(posted.at(-1)?.id, 8)
})
