// Sticky date marks, serialization-time only.
//   node --test tests/date-marks.test.ts
// The mark is `[YYYY-MM-DD HH:MM]` (device-local) prefixed to the SERIALIZED
// user turn: never stored, never in the UI, never in exports. Rules:
//  (1) the first user turn is always marked;
//  (2) any user turn whose local calendar date differs from the previous
//      mark's date is marked.
// The prefix must be a pure function of the stored rows (prompt-cache law).
import test from 'node:test'
import assert from 'node:assert'
import { toWireHistory, type HistoryTurn } from '../src/lib/chat.ts'

/** Fixed local timestamps — Date.parse without a zone parses as LOCAL, the
 *  same clock dateMark renders with, so the round-trip is exact. */
const t1a = Date.parse('2026-01-05T09:30:00')
const t1b = Date.parse('2026-01-05T14:15:00')
const t2a = Date.parse('2026-01-06T08:00:00')
const t2b = Date.parse('2026-01-06T09:00:00')

/** The expected mark for a local timestamp (re-derivation, not import:
 *  the FORMAT is what's under test). */
function mark(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

test('C7-1: the first user turn is always marked', () => {
  const wire = toWireHistory(
    [
      { role: 'user', content: 'hello', createdAt: t1a },
      { role: 'assistant', content: 'hi' },
    ],
    false,
  )
  assert.strictEqual(wire[0].content, `[${mark(t1a)}] hello`)
  // Assistant turns are never marked.
  assert.strictEqual(wire[1].content, 'hi')
})

test('C7-2: a date flip marks the next turn, and the marks persist across later serializations', () => {
  const base: HistoryTurn[] = [
    { role: 'user', content: 'q1', createdAt: t1a },
    { role: 'assistant', content: 'r1' },
    { role: 'user', content: 'q2', createdAt: t2a },
    { role: 'assistant', content: 'r2' },
  ]
  const first = toWireHistory(base, false)
  assert.strictEqual(first[0].content, `[${mark(t1a)}] q1`)
  assert.strictEqual(first[2].content, `[${mark(t2a)}] q2`)

  // A new turn lands the same day as the last mark: the old prefix must
  // be byte-identical to the previous request (cache stability).
  const later = toWireHistory([...base, { role: 'user', content: 'q3', createdAt: t2b }], false)
  assert.deepStrictEqual(later.slice(0, 4), first)
  assert.strictEqual(later[4].content, 'q3') // no second mark on the same day
})

test('C7-3: a same-day conversation carries only the first mark', () => {
  const wire = toWireHistory(
    [
      { role: 'user', content: 'q1', createdAt: t1a },
      { role: 'assistant', content: 'r1' },
      { role: 'user', content: 'q2', createdAt: t1b },
      { role: 'assistant', content: 'r2' },
    ],
    false,
  )
  assert.strictEqual(wire[0].content, `[${mark(t1a)}] q1`)
  assert.strictEqual(wire[2].content, 'q2')
})

test('turns without a createdAt serialize unchanged (no marks, no crash)', () => {
  assert.deepStrictEqual(
    toWireHistory([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }], false),
    [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: 'y' },
    ],
  )
})
