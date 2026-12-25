// Sync V2— the chat store on conversation trees.
//   node --test tests/store-tree.test.ts
// Same rig as d1.test.ts: fake-indexeddb + real Dexie + Pinia + the stub.
//
// What changes:
//   * every message row carries `parentMid` (the question's parent is the
//     tip of the shown path, the answer's parent is its question);
//   * regenerate works on ANY answer (`regenerate(index)`, index in
//     `messages`) and adds a SIBLING; edit-and-resend adds a sibling
//     question; nothing is deleted or mutated, no `msg:` tombstone;
//   * `messages` stays a flat array: the SHOWN PATH. Opening a
//     conversation shows the branch holding the newest message;
//     `showVersion(mid)` shows another version down to its newest leaf;
//     `versionsOf(mid)` = { index, count } for the "‹ 2/3 ›" navigator.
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
const PORT = 8820
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function startStub(port: number): Promise<ChildProcess> {
  const p = spawn(process.execPath, [STUB], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' })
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

/** The rows of a conversation, in insertion order. */
const rowsOf = async (convId: string) => db.messages.where('conversationId').equals(convId).sortBy('seq')
const shown = () => chat.messages.map((m) => m.content)
const shownMids = () => chat.messages.map((m) => m.mid)

/** A fresh conversation with two exchanges: u1 a1 u2 a2. */
async function twoExchanges(): Promise<string> {
  const conv = await chat.createConversation()
  await chat.sendMessage('first question')
  await chat.sendMessage('second question')
  return conv.id
}

/** Leave the conversation and open it again (what a reload does). */
async function reopen(id: string): Promise<void> {
  await chat.createConversation()
  await chat.setActive(id)
}

test('send: the question hangs under the shown tip, the answer under its question', async () => {
  const id = await twoExchanges()
  const rows = await rowsOf(id)
  assert.strictEqual(rows.length, 4)
  const [u1, a1, u2, a2] = rows
  assert.strictEqual(u1.parentMid, null)
  assert.strictEqual(a1.parentMid, u1.mid)
  assert.strictEqual(u2.parentMid, a1.mid)
  assert.strictEqual(a2.parentMid, u2.mid)
  assert.deepStrictEqual(shownMids(), rows.map((r) => r.mid))
})

test('regenerate the LAST answer: a sibling; the old answer stays in the database', async () => {
  const id = await twoExchanges()
  const before = await rowsOf(id)
  await chat.regenerate()
  const rows = await rowsOf(id)
  assert.strictEqual(rows.length, 5, 'nothing deleted, one answer added')
  const fresh = rows[4]
  assert.strictEqual(fresh.role, 'assistant')
  assert.strictEqual(fresh.parentMid, before[2].mid, 'same question as the old answer')
  assert.deepStrictEqual(shownMids(), [before[0].mid, before[1].mid, before[2].mid, fresh.mid])
  assert.deepStrictEqual(chat.versionsOf(fresh.mid!), { index: 1, count: 2 })
})

test('regenerate ANY answer: the later messages stay on the old branch, the new version ends the path', async () => {
  const id = await twoExchanges()
  const [u1, a1, u2, a2] = await rowsOf(id)
  await chat.regenerate(1) // a1, in the middle
  const rows = await rowsOf(id)
  assert.strictEqual(rows.length, 5)
  const fresh = rows[4]
  assert.strictEqual(fresh.parentMid, u1.mid)
  assert.deepStrictEqual(shownMids(), [u1.mid, fresh.mid], 'the new version ends the shown path')
  assert.deepStrictEqual(chat.versionsOf(fresh.mid!), { index: 1, count: 2 })
  assert.deepStrictEqual(chat.versionsOf(a1.mid!), { index: 0, count: 2 })
  // The old branch is intact and reachable.
  await chat.showVersion(a1.mid!)
  assert.deepStrictEqual(shownMids(), [u1.mid, a1.mid, u2.mid, a2.mid])
})

test('edit-and-resend: a sibling question; the old question and its answers are untouched', async () => {
  const id = await twoExchanges()
  const [u1, a1, u2, a2] = await rowsOf(id)
  await chat.editResend(2, 'second question, rephrased')
  const rows = await rowsOf(id)
  assert.strictEqual(rows.length, 6, 'a question and an answer added, nothing deleted')
  assert.strictEqual(rows[2].content, 'second question', 'the old question is not mutated')
  const [nu, na] = rows.slice(4)
  assert.strictEqual(nu.role, 'user')
  assert.strictEqual(nu.content, 'second question, rephrased')
  assert.strictEqual(nu.parentMid, a1.mid, 'same parent as the edited question')
  assert.strictEqual(na.parentMid, nu.mid)
  assert.deepStrictEqual(shownMids(), [u1.mid, a1.mid, nu.mid, na.mid])
  assert.deepStrictEqual(chat.versionsOf(nu.mid!), { index: 1, count: 2 })
  await chat.showVersion(u2.mid!)
  assert.deepStrictEqual(shownMids(), [u1.mid, a1.mid, u2.mid, a2.mid])
})

test('editing the FIRST question makes a sibling root', async () => {
  const id = await twoExchanges()
  const [u1] = await rowsOf(id)
  await chat.editResend(0, 'first question, rephrased')
  const rows = await rowsOf(id)
  const nu = rows[4]
  assert.strictEqual(nu.parentMid, null)
  assert.deepStrictEqual(chat.versionsOf(nu.mid!), { index: 1, count: 2 })
  assert.deepStrictEqual(chat.versionsOf(u1.mid!), { index: 0, count: 2 })
  assert.deepStrictEqual(shown(), ['first question, rephrased', chat.messages[1].content])
})

test('sending while an old branch is shown appends under the shown tip', async () => {
  const id = await twoExchanges()
  const [, a1, , a2] = await rowsOf(id)
  await chat.regenerate(1)
  await chat.showVersion(a1.mid!) // back on u1 a1 u2 a2
  await chat.sendMessage('third question')
  const rows = await rowsOf(id)
  const u3 = rows.find((r) => r.content === 'third question')!
  assert.strictEqual(u3.parentMid, a2.mid)
})

test('opening a conversation shows the branch holding the newest message', async () => {
  const id = await twoExchanges()
  const [u1, a1, u2, a2] = await rowsOf(id)
  await chat.regenerate(1) // newest message: the new a1 version
  const fresh = (await rowsOf(id))[4]
  await reopen(id)
  assert.deepStrictEqual(shownMids(), [u1.mid, fresh.mid])
  // Continue the OLD branch: it now holds the newest message.
  await chat.showVersion(a1.mid!)
  await chat.sendMessage('third question')
  await reopen(id)
  assert.deepStrictEqual(shownMids().slice(0, 4), [u1.mid, a1.mid, u2.mid, a2.mid])
  assert.strictEqual(chat.messages.at(-2)?.content, 'third question')
})

test('versionsOf: a message without siblings is 1 of 1', async () => {
  const id = await twoExchanges()
  const [u1, a1] = await rowsOf(id)
  assert.deepStrictEqual(chat.versionsOf(u1.mid!), { index: 0, count: 1 })
  assert.deepStrictEqual(chat.versionsOf(a1.mid!), { index: 0, count: 1 })
})

test('no msg: tombstone is written any more (nothing is deleted)', async () => {
  await twoExchanges()
  await chat.regenerate()
  await chat.editResend(0, 'edited')
  const msgTombs = (await db.tombstones.toArray()).filter((t) => t.key.startsWith('msg:'))
  assert.deepStrictEqual(msgTombs, [])
})

test('a confidential conversation saved later keeps its tree, both versions included', async () => {
  const conv = await chat.createConversation(true)
  await chat.sendMessage('secret question')
  await chat.regenerate()
  await chat.saveConversation()
  const rows = await rowsOf(conv.id)
  assert.strictEqual(rows.length, 3, 'the question and BOTH answers')
  const [u, a, b] = rows
  assert.strictEqual(u.parentMid, null)
  assert.strictEqual(a.parentMid, u.mid)
  assert.strictEqual(b.parentMid, u.mid)
})

test('retry of a failure that wrote nothing: the new answer is in the tree, and the next turn hangs under it', async () => {
  // A second stub whose first chat request answers 500: a UI-only failure
  // (no text, no tool) — the one case regenerate still replaces in place.
  const port = PORT + 1
  const failing = spawn(process.execPath, [STUB], { env: { ...process.env, PORT: String(port), FAIL_FIRST: '1' }, stdio: 'ignore' })
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) break } catch { /* not up yet */ }
      await sleep(100)
    }
    await useSettingsStore().update({ endpointUrl: `http://127.0.0.1:${port}` })
    const conv = await chat.createConversation()
    await chat.sendMessage('first question')
    assert.ok(chat.messages[1].error, 'the first request failed')
    await chat.regenerate()
    const retried = chat.messages[1]
    assert.ok(!retried.error && retried.content, 'the retry answered')
    assert.deepStrictEqual(chat.versionsOf(retried.mid!), { index: 0, count: 1 }, 'the failure left no version behind')
    await chat.sendMessage('second question')
    // In memory: the whole path is reachable in the tree (the navigator
    // reads it), not only after a reload.
    assert.deepStrictEqual(
      chat.messages.map((m) => m.mid),
      (await rowsOf(conv.id)).map((r) => r.mid),
    )
    await chat.showVersion(chat.messages[0].mid!)
    assert.strictEqual(chat.messages.length, 4, 'showVersion from the root still reaches the newest leaf')
  } finally {
    failing.kill()
    await useSettingsStore().update({ endpointUrl: `http://127.0.0.1:${PORT}` })
  }
})
