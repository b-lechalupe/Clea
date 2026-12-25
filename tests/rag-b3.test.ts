// A dead embeddings endpoint must never freeze the chat:
//  - a worker `error` message (or the worker crashing) settles every
//    pending search, so wiki_search rejects instead of waiting forever;
//  - embedTexts carries a deadline, so a host that hangs on connect
//    fails the request (=> lexical fallback) instead of stalling it.
//   node --test tests/rag-b3.test.ts
// Same fake-Worker rig as rag-reconfigure.test.ts. No stub endpoint is
// needed: no embeddings model is configured, so the flush never runs.
import 'fake-indexeddb/auto'
import { test } from 'node:test'
import assert from 'node:assert'
import http from 'node:http'
import { createPinia, setActivePinia } from 'pinia'

import { startRag, searchWiki } from '../src/lib/rag/rag.ts'
import { embedTexts } from '../src/lib/rag/embed.ts'
import { useSettingsStore } from '../src/stores/settings.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

class StubWorker {
  static created: StubWorker[] = []
  sent: Array<{ type: string; [k: string]: unknown }> = []
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(_url: URL) {
    StubWorker.created.push(this)
  }
  postMessage(msg: { type: string; [k: string]: unknown }) {
    this.sent.push(msg)
  }
}
globalThis.Worker = StubWorker as unknown as typeof Worker

setActivePinia(createPinia())
await useSettingsStore().update({ endpointUrl: 'http://127.0.0.1:1' })
startRag()
const w = StubWorker.created[0]
assert.ok(w, 'the worker was started')

test('An error message from the worker settles pending searches', async () => {
  const pending = searchWiki('anything', 5, ['root'])
  await sleep(50) // the search is now sitting in the waiter FIFO
  w.onmessage?.({ data: { type: 'error', message: 'boom' } } as MessageEvent)
  await assert.rejects(pending, /boom/)
})

test('A worker crash settles pending searches', async () => {
  const pending = searchWiki('anything', 5, ['root'])
  await sleep(50)
  w.onerror?.({})
  await assert.rejects(pending, /crashed/)
})

test('EmbedTexts gives up on a hung endpoint at the deadline', async () => {
  // Accepts the connection, never answers — the exact "hangs on connect
  // body" case that used to stall callers forever.
  const srv = http.createServer(() => {})
  await new Promise<void>((r) => srv.listen(8813, '127.0.0.1', r))
  const t0 = Date.now()
  await assert.rejects(embedTexts('http://127.0.0.1:8813', '', 'm', ['x'], 300))
  assert.ok(Date.now() - t0 < 2_000, 'fails at the deadline, not after')
  srv.closeAllConnections()
  srv.close()
})
