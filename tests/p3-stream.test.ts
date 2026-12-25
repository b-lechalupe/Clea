// StreamChat robustness against real servers.
//   node --test tests/p3-stream.test.ts
// A local HTTP server streams canned SSE bodies; no stub, no browser.
import test from 'node:test'
import assert from 'node:assert'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { streamChat } from '../src/lib/chat.ts'

let body = ''
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(body)
})
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
test.after(() => server.close())

const sse = (...chunks: unknown[]) => chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('')
const opts = () => ({ base, apiKey: '', model: 'm', messages: [{ role: 'user' as const, content: 'hi' }], signal: new AbortController().signal, onDelta: () => {} })

// Llama.cpp and vLLM report a failure in the middle of the stream as
// a data line `{"error": …}` (no `choices`). It used to be dropped, and the
// turn ended as an empty (or cut) answer with no explanation.
test('An SSE error payload fails the turn with the server\'s message', async () => {
  body = sse({ choices: [{ delta: { content: 'Hel' } }] }, { error: { message: 'out of memory', code: 500 } }, '[DONE]')
  await assert.rejects(streamChat(opts()), (e: Error) => /out of memory/.test(e.message))
  // Some servers send the error as a plain string.
  body = sse({ error: 'context size exceeded' })
  await assert.rejects(streamChat(opts()), (e: Error) => /context size exceeded/.test(e.message))
})

test('A normal stream is untouched', async () => {
  body = sse({ choices: [{ delta: { content: 'Hel' } }] }, { choices: [{ delta: { content: 'lo' } }] }, '[DONE]')
  assert.strictEqual((await streamChat(opts())).text, 'Hello')
})

// Some endpoints leave out the tool call id (or send only `index`).
// tool_call_id was then '' and strict servers rejected the next round.
// A missing id is generated: non-empty, distinct per call; a server id
// is kept as is.
test('Tool calls without an id get a generated one, distinct per call', async () => {
  body = sse(
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'wiki_search', arguments: '{"query":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, function: { name: 'wiki_open', arguments: '{"id":"x"}' } }] } }] },
    '[DONE]',
  )
  const { toolCalls } = await streamChat(opts())
  assert.strictEqual(toolCalls.length, 2)
  assert.deepStrictEqual(toolCalls.map((c) => c.name), ['wiki_search', 'wiki_open'])
  assert.strictEqual(toolCalls[0].arguments, '{"query":"a"}')
  for (const c of toolCalls) assert.ok(c.id.length > 0, 'an id')
  assert.notStrictEqual(toolCalls[0].id, toolCalls[1].id)
  // Two turns never reuse an id (a history may hold both).
  const again = await streamChat(opts())
  assert.ok(!again.toolCalls.some((c) => toolCalls.some((d) => d.id === c.id)))
})

test('An id the server sent is kept', async () => {
  body = sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_srv', function: { name: 'wiki_search', arguments: '{}' } }] } }] }, '[DONE]')
  assert.strictEqual((await streamChat(opts())).toolCalls[0].id, 'call_srv')
})
