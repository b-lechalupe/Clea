// Compaction core — boundary, transcript, context probe, trigger.
//   node --test tests/compaction.test.ts
import test from 'node:test'
import assert from 'node:assert'
import {
  buildTranscript,
  clipMiddle,
  compactionBoundary,
} from '../src/lib/compaction/transcript.ts'
import {
  compactionDue,
  contextReserve,
  estimateTokens,
  modelContextLength,
} from '../src/lib/compaction/context.ts'
import type { HistoryTurn } from '../src/lib/chat.ts'

const turn = (role: 'user' | 'assistant', content: string, extra: Partial<HistoryTurn> = {}): HistoryTurn =>
  ({ role, content, ...extra })

test('boundary = second most recent user turn; null with fewer than two user turns', () => {
  assert.equal(compactionBoundary([turn('user', 'q1')]), null)
  assert.equal(compactionBoundary([turn('assistant', 'a0'), turn('user', 'q1')]), null)
  assert.equal(
    compactionBoundary([turn('user', 'q1'), turn('assistant', 'a1'), turn('user', 'q2')]),
    0,
  )
  assert.equal(
    compactionBoundary([
      turn('user', 'q1'), turn('assistant', 'a1'),
      turn('user', 'q2'), turn('assistant', 'a2'),
      turn('user', 'q3'), turn('assistant', 'a3'),
    ]),
    2, // q2
  )
})

test('clipMiddle: <= 1000 chars untouched, above = first 500 + last 500, marked', () => {
  const short = 'x'.repeat(1000)
  assert.equal(clipMiddle(short), short)
  const long = 'h'.repeat(600) + 'm'.repeat(400) + 't'.repeat(600) // 1600 chars
  const clipped = clipMiddle(long)
  assert.ok(clipped.startsWith('h'.repeat(500)))
  assert.ok(clipped.endsWith('t'.repeat(500)))
  assert.ok(clipped.includes('1600 chars total'))
  assert.ok(clipped.length < long.length)
})

test('transcript: prefixes, order, tool trace lines, previous checkpoint first', () => {
  const transcript = buildTranscript(
    [
      turn('user', 'q1'),
      turn('assistant', 'a1', {
        toolTrace: [
          { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'wiki_search', arguments: '{"query":"x"}' } }] },
          { role: 'tool', tool_call_id: 'c1', content: 'R1' },
        ],
      }),
      turn('user', 'q2'),
    ],
    'OLD CHECKPOINT',
  )
  assert.equal(
    transcript,
    '<transcript>\n' +
      '[CHECKPOINT] OLD CHECKPOINT\n\n' +
      '[USER] q1\n\n' +
      '[TOOL_CALL] wiki_search {"query":"x"}\n\n' +
      '[TOOL_RESULT] R1\n\n' +
      '[ASSISTANT] a1\n\n' +
      '[USER] q2\n' +
      '</transcript>\nWrite the checkpoint',
  )
})

test('transcript: long tool args/results clipped, user/assistant content never clipped, reasoning absent', () => {
  const longResult = 'z'.repeat(3000)
  const longQuestion = 'q'.repeat(5000)
  const t = buildTranscript([
    turn('user', longQuestion),
    turn('assistant', '', {
      reasoning: 'THOUGHTS',
      toolTrace: [
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{"a":"' + 'y'.repeat(2000) + '"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: longResult },
      ],
    }),
  ])
  assert.ok(t.includes(longQuestion)) // user content full
  assert.ok(t.includes('truncated, 3000 chars total'))
  assert.ok(!t.includes(longResult))
  assert.ok(t.includes('truncated, 2008 chars total')) // the args JSON
  assert.ok(!t.includes('THOUGHTS')) // reasoning excluded
})

test('modelContextLength: field probe order, bogus values skipped, 32k fallback', () => {
  assert.equal(modelContextLength(undefined), 32_000)
  assert.equal(modelContextLength({ id: 'm' }), 32_000)
  assert.equal(modelContextLength({ id: 'm', context_length: 131_072 }), 131_072)
  // earlier field wins
  assert.equal(modelContextLength({ id: 'm', context_length: 32_768, max_input_tokens: 64_000 }), 32_768)
  // non-numeric / too-small values are skipped
  assert.equal(modelContextLength({ id: 'm', context_length: 'big', max_input_tokens: 16_000 }), 16_000)
  assert.equal(modelContextLength({ id: 'm', context_length: 1000, max_context_length: 40_000 }), 40_000)
  // a 16k model reports honestly: the gate below then keeps compaction off
  assert.equal(modelContextLength({ id: 'm', context_length: 16_000 }), 16_000)
})

// The reserve must hold a whole next turn (a
// long answer plus its reasoning) — a fixed 10k let one long chapter
// overflow the context before any compaction. Reserve = the larger of
// 10k and a quarter of the context.
test('contextReserve: 10k or a quarter of the context, the larger', () => {
  assert.equal(contextReserve(32_000), 10_000)
  assert.equal(contextReserve(40_000), 10_000)
  assert.equal(contextReserve(131_072), 32_768)
  assert.equal(contextReserve(196_608), 49_152)
})

test('compactionDue: 32k gate, reserve = contextReserve', () => {
  assert.ok(compactionDue(32_000, 22_001)) // 9_999 left
  assert.ok(!compactionDue(32_000, 21_999)) // 10_001 left
  assert.ok(!compactionDue(16_000, 15_000)) // below the gate
  assert.ok(compactionDue(131_072, 100_000)) // 31_072 left < 32_768
  assert.ok(!compactionDue(131_072, 95_000)) // 36_072 left
  assert.ok(compactionDue(196_608, 150_000)) // 46_608 left < 49_152
  assert.ok(!compactionDue(196_608, 140_000)) // 56_608 left
})

test('estimateTokens: chars/4 + per-message overhead', () => {
  assert.equal(estimateTokens([{ content: 'a'.repeat(400) }], ), 101) // 400/4 + 4, rounded
  assert.equal(estimateTokens([]), 0)
})
