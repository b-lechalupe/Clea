// Sync V2— compaction per branch.
//   node --test tests/store-compaction-tree.test.ts
// Same rig as store-tree.test.ts, with a stub that reports a large prompt
// count (PROMPT_TOKENS_BASE, as m4-compaction.spec.ts): every turn end is
// due, the first compaction lands on the third question.
//
// What changes:
//   * one checkpoint per anchor: conv.checkpoints[anchorMid] = {text, atMid};
//     the old fields (checkpoint, compactedThroughMid, compactedAtMid) are
//     no longer written, and dropped from a row the store rewrites;
//   * the wire takes the DEEPEST checkpoint on the shown path; a branch
//     without one sends its full path — another branch's checkpoint is
//     never deleted, only ignored;
//   * maybeCompact reads the PATH of the turn that just ended, never the
//     whole conversation;
//   * `shownCheckpoint` (getter) = the checkpoint of the shown path, for
//     the chip: { anchor, text, atMid } or null.
import 'fake-indexeddb/auto'
import { test, after } from 'node:test'
import assert from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'

class StubWorker {
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(_url: URL) {}
  postMessage() {}
}
globalThis.Worker = StubWorker as unknown as typeof Worker

const { db } = await import('../src/lib/db.ts')
const { useSettingsStore } = await import('../src/stores/settings.ts')
const { useChatStore } = await import('../src/stores/chat.ts')

const STUB = fileURLToPath(new URL('./stub-server.mjs', import.meta.url))
const PORT = 8823
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function startStub(port: number): Promise<ChildProcess> {
  const p = spawn(process.execPath, [STUB], {
    env: { ...process.env, PORT: String(port), PROMPT_TOKENS_BASE: '22000' },
    stdio: 'ignore',
  })
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) return p
    } catch { /* not up yet */ }
    await sleep(100)
  }
  throw new Error(`stub on port ${port} never came up`)
}

setActivePinia(createPinia())
const stub = await startStub(PORT)
after(() => stub.kill())
await useSettingsStore().update({ endpointUrl: `http://127.0.0.1:${PORT}`, apiKey: 'k', chatModel: 'stub-chat-model' })
const chat = useChatStore()
await chat.init()
await chat.refreshModels() // no context_length: the 32k default, due at 22k used

/** The last non-compressor chat request the stub saw: its USER messages
 *  (stamped with their time — hence `includes`, not equality). The
 *  answers are left out: the stub's echo may quote earlier turns. */
async function lastWire(): Promise<string[]> {
  const body = (await (await fetch(`http://127.0.0.1:${PORT}/last`)).json()) as { messages?: { role: string; content?: string }[] }
  return (body.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content ?? '')
}
const has = (wire: string[], text: string) => wire.some((c) => c.includes(text))

/** Wait until no compaction runs (maybeCompact is fire-and-forget). */
async function settled(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    await sleep(30)
    if (!chat.compression) return
  }
  throw new Error(`compaction never settled: ${JSON.stringify(chat.compression)}`)
}

async function ask(q: string): Promise<void> {
  await chat.sendMessage(q)
  await settled()
}

const rowsOf = async (convId: string) => db.messages.where('conversationId').equals(convId).sortBy('seq')

/** A conversation compacted once: u1 a1 u2 a2 u3 a3, anchor a1 (the
 *  boundary is u2, the second most recent question), chip after a3. */
async function compacted(): Promise<string> {
  const conv = await chat.createConversation()
  await ask('Q1 sea')
  await ask('Q2 sky')
  await ask('Q3 fire')
  return conv.id
}

test('a compaction writes ONE checkpoint keyed by its anchor, and no old field', async () => {
  const id = await compacted()
  const [, a1, , , , a3] = await rowsOf(id)
  const conv = chat.conversations.find((c) => c.id === id)!
  assert.deepStrictEqual(Object.keys(conv.checkpoints ?? {}), [a1.mid])
  assert.strictEqual(conv.checkpoints![a1.mid!].atMid, a3.mid, 'the chip goes after the answer that triggered it')
  assert.match(conv.checkpoints![a1.mid!].text, /CHECKPOINT/)
  const row = await db.conversations.get(id)
  assert.deepStrictEqual(Object.keys(row?.checkpoints ?? {}), [a1.mid])
  for (const old of ['checkpoint', 'compactedThroughMid', 'compactedAtMid']) {
    assert.ok(!(old in row!), `no ${old} on the row`)
  }
})

test('the wire carries the checkpoint, then the path after the anchor', async () => {
  await compacted()
  await ask('Q4 ice')
  const wire = await lastWire()
  assert.match(wire[0], /CHECKPOINT/)
  assert.ok(!has(wire, 'Q1 sea'), 'the compressed region is gone')
  assert.ok(has(wire, 'Q2 sky') && has(wire, 'Q4 ice'))
})

test('a branch forked inside the compressed region sends its full path; the other checkpoint is kept', async () => {
  const id = await compacted()
  const [, a1] = await rowsOf(id)
  await chat.regenerate(1) // a1: the anchor itself gets a sibling
  await settled()
  const wire = await lastWire()
  assert.ok(!has(wire, 'CHECKPOINT'), 'no checkpoint on this path')
  assert.ok(has(wire, 'Q1 sea'))
  const conv = chat.conversations.find((c) => c.id === id)!
  assert.ok(conv.checkpoints?.[a1.mid!], 'the old branch keeps its checkpoint')
  assert.ok((await db.conversations.get(id))?.checkpoints?.[a1.mid!], 'in the database too')
})

test('shownCheckpoint follows the shown path', async () => {
  const id = await compacted()
  const [, a1, , , , a3] = await rowsOf(id)
  assert.deepStrictEqual(
    { anchor: chat.shownCheckpoint?.anchor, atMid: chat.shownCheckpoint?.atMid },
    { anchor: a1.mid, atMid: a3.mid },
  )
  await chat.regenerate(1)
  await settled()
  assert.strictEqual(chat.shownCheckpoint, null, 'the new branch has none')
  await chat.showVersion(a1.mid!)
  assert.strictEqual(chat.shownCheckpoint?.anchor, a1.mid, 'back on the old branch: its checkpoint again')
})

test('a branch compacts on its own, from its own path only', async () => {
  const id = await compacted()
  const [, a1] = await rowsOf(id)
  await chat.regenerate(1) // new branch: u1 a1'
  await settled()
  await ask('B2 rain')
  await ask('B3 snow') // third question on this path: it compacts
  const conv = chat.conversations.find((c) => c.id === id)!
  const keys = Object.keys(conv.checkpoints ?? {})
  assert.strictEqual(keys.length, 2, 'one checkpoint per branch')
  assert.ok(keys.includes(a1.mid!))
  const shownMids = chat.messages.map((m) => m.mid)
  const fresh = keys.find((k) => k !== a1.mid)!
  assert.ok(shownMids.includes(fresh), 'the new anchor is on the new path')
  assert.strictEqual(chat.shownCheckpoint?.anchor, fresh)
  await ask('B4 hail')
  const wire = await lastWire()
  assert.match(wire[0], /CHECKPOINT/)
  assert.ok(!has(wire, 'Q2 sky') && !has(wire, 'Q3 fire'), 'nothing from the other branch')
})

test('maybeCompact never compresses a conversation whose PATH is short, however long the tree', async () => {
  const id = await compacted()
  const before = Object.keys(chat.conversations.find((c) => c.id === id)!.checkpoints ?? {})
  // A new first question: a sibling root, a path of one question.
  await chat.editResend(0, 'Q1 sea, rephrased')
  await settled()
  const after = Object.keys(chat.conversations.find((c) => c.id === id)!.checkpoints ?? {})
  assert.deepStrictEqual(after, before, 'one question on the path: nothing to compress')
})
