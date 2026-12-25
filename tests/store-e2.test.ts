// Sync V2— tool calls on trees.
//   node --test tests/store-e2.test.ts
// Tool side effects live outside the tree: a new version that runs the
// tools again writes twice. So:
//   * Retry on a failed turn: the new sibling INHERITS the failed attempt's
//     trace and resumes from it (the trace ends the wire history). Nothing
//     runs twice;
//   * Regenerate on a finished turn: inherits the trace only if a WRITE tool
//     ran (a tool without `readOnly`), else starts clean;
//   * an endpoint without tools never gets a trace.
// The inherited trace is stored with the new version (kept + new), and its
// tool marks restart at offset 0 (the old text is gone).
import 'fake-indexeddb/auto'
import { test, after } from 'node:test'
import assert from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'

import { db } from '../src/lib/db.ts'
import { registerWikiTools } from '../src/lib/wiki-tools.ts'
import { useSettingsStore } from '../src/stores/settings.ts'
import { useChatStore } from '../src/stores/chat.ts'

const STUB = fileURLToPath(new URL('./stub-server.mjs', import.meta.url))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const stubs: ChildProcess[] = []
after(() => stubs.forEach((s) => s.kill()))

async function startStub(port: number, env: Record<string, string>): Promise<void> {
  const p = spawn(process.execPath, [STUB], { env: { ...process.env, LAST_SKIP_TITLE: '1', ...env, PORT: String(port) }, stdio: 'ignore' })
  stubs.push(p)
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) return
    } catch { /* not up yet */ }
    await sleep(100)
  }
  throw new Error(`stub on port ${port} never came up`)
}

// A: wiki_create runs in round 0, the request carrying its result 500s once.
const FAILS = 8824
// B: wiki_create on every request that has no tool result yet.
const WRITES = 8825
// C: wiki_search (read-only) on every request that has no tool result yet.
const READS = 8826
// D: an endpoint that refuses `tools`.
const NO_TOOLS = 8827
// E: as A, for the no-tools test (A's single failure is spent by then).
const FAILS_E4 = 8828

setActivePinia(createPinia())
registerWikiTools()
await startStub(FAILS, { TOOLS: '1', FAIL_AFTER_TOOL: '1', TOOL_NAME: 'wiki_create' })
await startStub(WRITES, { TOOLS: '1', TOOL_NAME: 'wiki_create' })
await startStub(READS, { TOOLS: '1', TOOL_NAME: 'wiki_search' })
await startStub(NO_TOOLS, { REJECT_TOOLS: '1' })
await startStub(FAILS_E4, { TOOLS: '1', FAIL_AFTER_TOOL: '1', TOOL_NAME: 'wiki_create' })

const settings = useSettingsStore()
await settings.update({ endpointUrl: `http://127.0.0.1:${FAILS}`, apiKey: 'k', chatModel: 'stub-chat-model' })
const chat = useChatStore()
await chat.init()

const use = (port: number) => settings.update({ endpointUrl: `http://127.0.0.1:${port}` })
const notes = async (q: string) => (await db.wiki.toArray()).filter((w) => w.title === `Stub note: ${q}`).length
type Wire = { role: string; content?: string; tool_calls?: unknown[] }
async function lastWire(port: number): Promise<{ messages: Wire[]; tools?: unknown[] }> {
  return (await (await fetch(`http://127.0.0.1:${port}/last`)).json()) as { messages: Wire[]; tools?: unknown[] }
}
const assistantRows = async (convId: string) =>
  (await db.messages.where('conversationId').equals(convId).sortBy('seq')).filter((r) => r.role === 'assistant')

test('Retry after a failure that followed a write: the note is written ONCE; the new version resumes from the kept trace', async () => {
  await use(FAILS)
  const conv = await chat.createConversation()
  await chat.sendMessage('retry note')
  const failed = chat.messages[1]
  assert.ok(failed.error, 'round 1 failed')
  assert.strictEqual(await notes('retry note'), 1, 'wiki_create ran once')

  await chat.regenerate() // the Retry button
  const fresh = chat.messages[1]
  assert.ok(!fresh.error && fresh.content, 'the retry answered')
  assert.strictEqual(await notes('retry note'), 1, 'nothing ran twice')

  // The wire of the retry ends with the kept round: tool_calls, then result.
  const wire = (await lastWire(FAILS)).messages
  assert.strictEqual(wire.at(-1)?.role, 'tool')
  assert.strictEqual(wire.at(-2)?.role, 'assistant')
  assert.ok(wire.at(-2)?.tool_calls?.length)

  // Stored with the new version; the failed attempt stays as the old one.
  const rows = await assistantRows(conv.id)
  assert.strictEqual(rows.length, 2)
  const row = rows.find((r) => r.mid === fresh.mid)!
  assert.strictEqual(row.toolTrace?.length, 2, 'kept call + result')
  assert.strictEqual((row.toolTrace?.[0] as Wire).tool_calls?.length, 1)
  // The kept tool line shows at the top of the new answer.
  assert.strictEqual(fresh.toolActivity?.[0]?.at, 0)
  assert.strictEqual(fresh.toolActivity?.[0]?.name, 'wiki_create')
})

test('Regenerate a finished turn where a WRITE tool ran: the trace is inherited, nothing runs twice', async () => {
  await use(WRITES)
  await chat.createConversation()
  await chat.sendMessage('write note')
  assert.ok(!chat.messages[1].error)
  assert.strictEqual(await notes('write note'), 1)

  await chat.regenerate()
  assert.strictEqual(await notes('write note'), 1, 'the regenerated version did not write again')
  const wire = (await lastWire(WRITES)).messages
  assert.strictEqual(wire.at(-1)?.role, 'tool', 'the kept round ends the wire')
  assert.strictEqual(chat.messages[1].toolTrace?.length, 2, 'only the kept round, no new call')
})

test('Regenerate a finished turn where only READ tools ran: a clean start (the search runs again)', async () => {
  await use(READS)
  await chat.createConversation()
  await chat.sendMessage('read only')
  assert.strictEqual(chat.messages[1].toolTrace?.length, 2)

  await chat.regenerate()
  const wire = (await lastWire(READS)).messages
  // The request that answered carries the NEW round (one call + result),
  // not the old one in front of it.
  assert.strictEqual(wire.filter((m) => m.role === 'tool').length, 1, 'one round on the wire: its own')
  assert.strictEqual(chat.messages[1].toolTrace?.length, 2, 'its own trace only')
})

test('Regenerate an answer in the MIDDLE: the trace inherited is that answer\'s, never a later one\'s', async () => {
  await use(WRITES)
  const conv = await chat.createConversation()
  await chat.sendMessage('first write')
  await use(READS)
  await chat.sendMessage('then read')
  await use(WRITES)
  await chat.regenerate(1) // the first answer, which wrote
  assert.strictEqual(await notes('first write'), 1, 'not written again')
  const fresh = chat.messages[1]
  const kept = fresh.toolTrace?.[0] as Wire | undefined
  assert.ok(kept?.tool_calls?.length, 'inherited')
  assert.strictEqual(chat.messages.length, 2, 'the new version ends the path')
  assert.strictEqual((await assistantRows(conv.id)).length, 3)
})

test('An endpoint without tools never gets the kept trace', async () => {
  await use(FAILS_E4)
  await chat.createConversation()
  await chat.sendMessage('demoted note')
  assert.ok(chat.messages[1].error)
  await use(NO_TOOLS)
  await chat.regenerate()
  assert.ok(!chat.messages[1].error, 'the demoted request answered')
  const body = await lastWire(NO_TOOLS)
  assert.ok(!body.tools?.length, 'sent without tools')
  assert.ok(!body.messages.some((m) => m.role === 'tool' || m.tool_calls?.length), 'no tool message on the wire')
})
