// Image attachments: capability probe + wire shape.
//   node --test tests/images.test.ts
// Capability is `architecture.input_modalities` from /v1/models (OpenRouter /
// llama-swap shape): an image part is sent ONLY when the list contains
// exactly 'image'. Absent / malformed hints mean "hidden", never "assume"
// (foolproof: the `+` must not offer what the endpoint cannot take).
// Wire shape is OpenAI's multipart content: text part first (carrying the
// sticky date mark), then one image_url part per data URL, verbatim —
// the same data URL on every later request (prompt-cache law, no
// re-encode). No images: `content` stays a plain string, as before.
import test from 'node:test'
import assert from 'node:assert'
import { supportsImages, type ModelInfo } from '../src/lib/llm.ts'
import { svgMessageText, toWireHistory } from '../src/lib/chat.ts'

const t1a = Date.parse('2026-01-05T09:30:00')
function mark(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
const D1 = 'data:image/png;base64,QUJD'
const D2 = 'data:image/jpeg;base64,REVG'

test('supportsImages: true only when input_modalities lists image', () => {
  assert.strictEqual(supportsImages({ id: 'v', architecture: { input_modalities: ['text', 'image'] } }), true)
  assert.strictEqual(supportsImages({ id: 'v', architecture: { input_modalities: ['image'] } }), true)
  assert.strictEqual(supportsImages({ id: 't', architecture: { input_modalities: ['text'] } }), false)
  assert.strictEqual(supportsImages({ id: 'v', architecture: { input_modalities: ['text', 'video'] } }), false)
  assert.strictEqual(supportsImages({ id: 'c', architecture: { input_modalities: ['IMAGE'] } }), false)
})

test('supportsImages: absent or malformed hints are false, never assumed', () => {
  assert.strictEqual(supportsImages({ id: 'bare' }), false)
  assert.strictEqual(supportsImages({ id: 'noarch', architecture: {} }), false)
  assert.strictEqual(supportsImages({ id: 'str', architecture: { input_modalities: 'image' } } as ModelInfo), false)
  assert.strictEqual(supportsImages({ id: 'nul', architecture: { input_modalities: null } } as ModelInfo), false)
  assert.strictEqual(supportsImages({ id: 'empty', architecture: { input_modalities: [] } }), false)
})

test('toWireHistory: images become text part then image_url parts, data URLs verbatim', () => {
  const wire = toWireHistory(
    [{ role: 'user', content: 'describe this', images: [D1, D2], createdAt: t1a }, { role: 'assistant', content: 'ok' }],
    false,
  )
  assert.deepStrictEqual(wire[0].content, [
    { type: 'text', text: `[${mark(t1a)}] describe this` },
    { type: 'image_url', image_url: { url: D1 } },
    { type: 'image_url', image_url: { url: D2 } },
  ])
  assert.strictEqual(wire[1].content, 'ok')
})

test('toWireHistory: image-only turn has no text part', () => {
  const wire = toWireHistory([{ role: 'user', content: '', images: [D1], createdAt: t1a }], false)
  assert.deepStrictEqual(wire[0].content, [{ type: 'image_url', image_url: { url: D1 } }])
  const unmarked = toWireHistory([{ role: 'user', content: '', images: [D1] }], false)
  assert.deepStrictEqual(unmarked[0].content, [{ type: 'image_url', image_url: { url: D1 } }])
})

test('toWireHistory: no images keeps content a plain string', () => {
  const wire = toWireHistory([{ role: 'user', content: 'plain', createdAt: t1a }], false)
  assert.strictEqual(wire[0].content, `[${mark(t1a)}] plain`)
})

test('toWireHistory: images on an assistant turn are ignored (string content)', () => {
  const wire = toWireHistory([{ role: 'assistant', content: 'answer', images: [D1] }], false)
  assert.strictEqual(wire[0].content, 'answer')
})

test('svgMessageText: dedicated user message, name then fenced svg', () => {
  assert.strictEqual(
    svgMessageText('diagram.svg', '<svg viewBox="0 0 1 1"/>\n'),
    'diagram.svg\n```svg\n<svg viewBox="0 0 1 1"/>\n```',
  )
  assert.strictEqual(svgMessageText('x.svg', '  <svg/>\n\n'), 'x.svg\n```svg\n<svg/>\n```')
})
