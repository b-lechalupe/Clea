// A failure in round ≥ 1 used to kill the tool rounds that
// already ran: streamChatWithTools threw, its partial trace died with it,
// and nothing was persisted (empty text). The side effects were REAL
// (wiki_create ran!), so the next turn's history must carry the trace —
// otherwise a Retry makes the model create the note a second time.
//   node --test tests/b7-remainder.test.ts
// Same rig as b11.test.ts (fake-indexeddb + real Dexie + pinia + live stub
// endpoint), but TOOLS=1 + FAIL_AFTER_TOOL=1: the stub answers the round-0
// tool call, then 500s the request that carries the tool result.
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
const PORT = 8819
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function startStub(port: number, env: Record<string, string>): Promise<ChildProcess> {
  const p = spawn(process.execPath, [STUB], { env: { ...process.env, ...env, PORT: String(port) }, stdio: 'ignore' })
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
// main.ts registers the tools for the app; the test must do the same
// (Pinia-first: the executors read the projects store).
registerWikiTools()
const stub = await startStub(PORT, { TOOLS: '1', FAIL_AFTER_TOOL: '1', TOOL_NAME: 'wiki_create' })
after(() => stub.kill())

// chatModel BEFORE the boot: the root project is seeded with it, and that
// is the model every conversation created here carries.
await useSettingsStore().update({
  endpointUrl: `http://127.0.0.1:${PORT}`,
  apiKey: 'k',
  chatModel: 'stub-chat-model',
})
const chat = useChatStore()
await chat.init()

test('a failure after a tool round keeps the partial trace (B-7 remainder)', async () => {
  const conv = await chat.createConversation()
  // Round 0: the stub calls wiki_create (it runs — real side effect).
  // Round 1 (the request carrying the tool result): 500.
  await chat.sendMessage('remember this note')

  // The error is surfaced in the UI…
  const live = chat.messages.filter((m) => m.role === 'assistant').pop()
  assert.ok(live?.error, 'the failed turn shows its error in the UI')
  // …but the side effect is real: the note exists.
  // `title` is not an index — scan the (tiny) table.
  const note = (await db.wiki.toArray()).find((w) => w.title === 'Stub note: remember this note')
  assert.ok(note, 'wiki_create ran despite the round-1 failure')

  // The persisted row: empty content, its error (The block survives a
  // reload), and the round-0 trace (assistant tool_calls + tool result).
  const row = (await db.messages.where('conversationId').equals(conv.id).toArray())
    .find((r) => r.role === 'assistant')
  assert.ok(row, 'a failed turn that ran tools still persists its row')
  assert.equal(row.content, '')
  assert.ok(row.error, 'C12: the error rides the row')
  assert.ok(row.toolTrace?.length === 2, 'the partial trace (call + result) was persisted')
  assert.equal(row.toolTrace?.[0]?.tool_calls?.[0]?.function.name, 'wiki_create')

  // The next turn's request must replay the trace — otherwise the model
  // would not know the note exists and would create it again.
  await chat.sendMessage('did that work?')
  const last = await (await fetch(`http://127.0.0.1:${PORT}/last`)).text()
  const lastBody = JSON.parse(last)
  const wireRoles = (lastBody.messages ?? []).map((m: { role: string }) => m.role)
  assert.ok(wireRoles.includes('tool'), 'the next request carries the tool result from the failed turn')
  assert.ok(last.includes('Stub note: remember this note'), 'the trace (with its result) rides in the next request')
})
