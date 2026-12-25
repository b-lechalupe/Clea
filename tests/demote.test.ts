// The demotion must fire only when the endpoint rejects the
// `tools` field itself, on round 0. Anything else (bad key, unknown
// model, context overflow, a later tool round) is a real error the user
// must see — not a reason to strip the tools silently.
//   node --test tests/demote.test.ts
import test from 'node:test'
import assert from 'node:assert'
import { HttpError, shouldDemoteTools } from '../src/lib/chat.ts'

test('demotes on a round-0 400/422 that names the tools field', () => {
  assert.ok(shouldDemoteTools(new HttpError(400, "Unsupported parameter: 'tools'"), 0))
  assert.ok(shouldDemoteTools(new HttpError(422, 'Unknown parameter: tool_choice'), 0))
  assert.ok(shouldDemoteTools(new HttpError(400, 'function calling is not supported by this model'), 0))
})

test('never demotes on unrelated 4xx or transport errors', () => {
  assert.ok(!shouldDemoteTools(new HttpError(401, 'Invalid API key'), 0))
  assert.ok(!shouldDemoteTools(new HttpError(404, 'model gpt-x not found'), 0))
  assert.ok(!shouldDemoteTools(new HttpError(413, 'payload too large'), 0))
  assert.ok(!shouldDemoteTools(new HttpError(400, 'This model\'s maximum context length is 65536 tokens'), 0))
  assert.ok(!shouldDemoteTools(new HttpError(500, 'internal error'), 0))
  assert.ok(!shouldDemoteTools(new Error('Failed to fetch'), 0))
})

test('never demotes after round 0 (tools already ran, partial trace would be lost)', () => {
  assert.ok(!shouldDemoteTools(new HttpError(400, "Unsupported parameter: 'tools'"), 1))
  assert.ok(!shouldDemoteTools(new HttpError(422, 'tool_choice unsupported'), 3))
})

// The match was /tools?|tool_choice|function/i on the whole body, so
// a context overflow that mentions "functions", or any 400 that names a
// tool message or echoes the request, was read as "this model can't use
// tools" — the symptom this guards against (tools stripped, the real error hidden).
test('A context overflow or a tool-message error is never a demotion', () => {
  // OpenAI's overflow body counts the tool definitions as "functions".
  assert.ok(!shouldDemoteTools(new HttpError(400, "This model's maximum context length is 8192 tokens. However, your messages resulted in 9100 tokens (8000 in the messages, 1100 in the functions). Please reduce the length of the messages or functions."), 0))
  assert.ok(!shouldDemoteTools(new HttpError(400, '{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error"}}'), 0))
  // A malformed history, not a missing feature.
  assert.ok(!shouldDemoteTools(new HttpError(400, "Invalid parameter: messages with role 'tool' must be a response to a preceeding message with 'tool_calls'."), 0))
  assert.ok(!shouldDemoteTools(new HttpError(422, '{"detail":[{"loc":["body","messages",3,"content"],"msg":"field required"}],"body":{"model":"m","tools":[{"type":"function"}]}}'), 0))
})

test('Field-shaped rejections still demote', () => {
  assert.ok(shouldDemoteTools(new HttpError(400, '{"error":{"message":"tools is not supported","param":"tools"}}'), 0))
  assert.ok(shouldDemoteTools(new HttpError(400, 'Unrecognized request argument supplied: tools'), 0))
  assert.ok(shouldDemoteTools(new HttpError(422, '{"detail":[{"type":"extra_forbidden","loc":["body","tools"],"msg":"Extra inputs are not permitted"}]}'), 0))
})
