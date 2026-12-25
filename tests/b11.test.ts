// A conversation switch that lands between the caller's IndexedDB
// round-trips and runAssistant's capture must not re-target the turn: the
// answer streams into the conversation the message was sent to, not into
// the one the user switched to. (Old code read this.messages inside
// runAssistant — after the caller's awaits — so a switch in that window
// made `live` and the history point at the wrong conversation.)
//   node --test tests/b11.test.ts
// Same rig as reembed.test.ts (fake-indexeddb + real Dexie + pinia +
// live stub endpoint).
import 'fake-indexeddb/auto'
import { test, after } from 'node:test'
import assert from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'

import { db } from '../src/lib/db.ts'
import { useSettingsStore } from '../src/stores/settings.ts'
import { useChatStore } from '../src/stores/chat.ts'

const STUB = fileURLToPath(new URL('./stub-server.mjs', import.meta.url))
const PORT = 8817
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

setActivePinia(createPinia())
const stub = await startStub(PORT)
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

test('a switch mid-send cannot re-target the stream', async () => {
  const a = await chat.createConversation()
  const b = await chat.createConversation() // b is now the active one
  await chat.setActive(a.id)

  // Send to A without awaiting: it is now stuck in its IndexedDB
  // round-trips (first persist of the conversation + user message).
  const done = chat.sendMessage('hello-a')
  // The switch. setActive's synchronous part (activeId + messages = [])
  // runs BEFORE sendMessage's awaited round-trips resume, so with the old
  // capture-in-runAssistant code the turn would read b's array.
  await chat.setActive(b.id)
  await done

  const aRows = await db.messages.where('conversationId').equals(a.id).toArray()
  const bRows = await db.messages.where('conversationId').equals(b.id).toArray()
  const aAnswer = aRows.find((r) => r.role === 'assistant')
  // The answer (the stub echoes the last user message) landed in A…
  assert.ok(aAnswer, 'conversation A has its assistant answer')
  assert.match(aAnswer.content, /hello-a/)
  // …and B took nothing, in the DB or in memory.
  assert.equal(bRows.length, 0)
  assert.ok(!chat.messages.some((m) => /hello-a/.test(m.content)))
})
