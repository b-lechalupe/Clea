// The tool round-trip (stream → tool_calls → execute → re-stream).
//   node --test tests/tools.test.ts
// No browser, no IndexedDB: the loop is pure streaming logic, exercised
// against the stub endpoint, which can be told to answer with tool calls.
import test from 'node:test'
import assert from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { executeToolCall, registerTool, toolDefinitions, type ToolContext } from '../src/lib/tools.ts'
import { streamChat, streamChatWithTools, toWireHistory, type ChatMessage } from '../src/lib/chat.ts'

const STUB = fileURLToPath(new URL('./stub-server.mjs', import.meta.url))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function startStub(port: number, env: Record<string, string>): Promise<ChildProcess> {
  const p = spawn(process.execPath, [STUB], { env: { ...process.env, PORT: String(port), ...env }, stdio: 'ignore' })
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

// One stub that answers with a tool call, one that never stops calling.
let plain: ChildProcess
let looping: ChildProcess

// The stub answers with a call to its FIRST advertised tool, hence this name.
registerTool({ name: 'stub_tool', description: 'echoes the query', parameters: { type: 'object' } },
  async (args) => `echo: ${String(args.query)}`)

/** The turn context the store would pass: a fixed project + signal. */
const testCtx: ToolContext = { projectId: 'root', signal: new AbortController().signal }

test.before(async () => {
  plain = await startStub(8791, { TOOLS: '1' })
  looping = await startStub(8792, { TOOLS: '1', TOOL_LOOPS: '1' })
})
test.after(() => {
  plain?.kill()
  looping?.kill()
})

// The exact wire sequence the stub's single round-trip produces — the shape
// the store persists on the assistant row and replays later.
const ROUND_TRIP: ChatMessage[] = [
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'stub_tool', arguments: '{"query":"hello"}' } }],
  },
  { role: 'tool', tool_call_id: 'call-1', content: 'echo: hello' },
]

const opts = (port: number, messages: unknown[]) => ({
  base: `http://127.0.0.1:${port}`,
  apiKey: '',
  model: 'stub-chat-model',
  messages,
  signal: new AbortController().signal,
  onDelta: () => {},
})

test('tool_call deltas split across chunks accumulate per index', async () => {
  const res = await streamChat({ ...opts(8791, [{ role: 'user', content: 'hello' }]), tools: toolDefinitions() })
  assert.deepStrictEqual(res.toolCalls, [
    { id: 'call-1', name: 'stub_tool', arguments: '{"query":"hello"}' },
  ])
})

test('empty tool list => no `tools` field on the wire (E4: payload unchanged)', async () => {
  const res = await streamChat({ ...opts(8791, [{ role: 'user', content: 'hello' }]), tools: [] })
  assert.deepStrictEqual(res.toolCalls, [])
  assert.ok(res.text.includes('You said: "hello"'))
})

test('round-trip: the call is executed, its result streamed back, the answer returned', async () => {
  const activity: string[] = []
  const { text, trace } = await streamChatWithTools(
    { ...opts(8791, [{ role: 'user', content: 'hello' }]), tools: toolDefinitions() },
    (call) => executeToolCall(call, testCtx),
    (label) => activity.push(label),
  )
  assert.deepStrictEqual(activity, ['stub_tool'])
  assert.ok(text.includes('The tool said: "echo: hello"'), text)
  assert.deepStrictEqual(trace, ROUND_TRIP)
})

test('a stored turn replays its tool round-trip in the next request', async () => {
  const history = toWireHistory(
    [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'The tool said: "echo: hello"', toolTrace: ROUND_TRIP },
      { role: 'user', content: 'and again' },
    ],
    true,
  )
  assert.deepStrictEqual(history.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'user'])
  assert.strictEqual(history[2].tool_call_id, 'call-1')
  // An endpoint that was given no tools must not see tool messages.
  assert.deepStrictEqual(toWireHistory([{ role: 'assistant', content: 'x', toolTrace: ROUND_TRIP }], false), [
    { role: 'assistant', content: 'x' },
  ])
})

// No round bound, on purpose (a looping model is stopped by the user with
// Stop): a model that keeps calling tools keeps getting them,
// round after round, until the turn is aborted.
test('no round bound: a looping model keeps its tools until Stop', async () => {
  const activity: string[] = []
  const ac = new AbortController()
  const turn = streamChatWithTools(
    { ...opts(8792, [{ role: 'user', content: 'hello' }]), signal: ac.signal, tools: toolDefinitions() },
    (call) => executeToolCall(call, testCtx),
    (label) => {
      activity.push(label)
      if (activity.length === 12) ac.abort() // well past the old bound of 5
    },
  )
  await assert.rejects(turn, (err: Error) => err.name === 'AbortError')
  assert.ok(activity.length >= 12, `ran ${activity.length} rounds`)
  // Every request carried the tools (the stub answers a tool-less one in words).
  const last = await (await fetch('http://127.0.0.1:8792/last')).json() as { tools?: unknown[] }
  assert.ok(Array.isArray(last.tools) && last.tools.length > 0)
})

test('unknown or broken tools come back as readable text, never a throw', async () => {
  assert.ok((await executeToolCall({ id: 'x', name: 'nope', arguments: '{}' }, testCtx)).includes('not available'))
  assert.ok((await executeToolCall({ id: 'x', name: 'stub_tool', arguments: '{oops' }, testCtx)).includes('failed'))
})

// LAST in the file on purpose: the stub answers with a call to its FIRST
// advertised tool, so a never-settling tool must not be registered before
// the round-trip tests above.
test('Stop ends the turn even while a tool never settles', async () => {
  registerTool(
    { name: 'slow_tool', description: 'never settles', parameters: { type: 'object' } },
    () => new Promise<string>(() => {}), // e.g. a search behind a dead endpoint
  )
  const ac = new AbortController()
  const t0 = Date.now()
  const pending = executeToolCall({ id: 'x', name: 'slow_tool', arguments: '{}' }, { projectId: 'root', signal: ac.signal })
  await sleep(50)
  ac.abort() // the user hits Stop
  await assert.rejects(pending, (err: Error) => err.name === 'AbortError')
  assert.ok(Date.now() - t0 < 2_000, 'the abort wins immediately, not when the tool settles (never)')
})
