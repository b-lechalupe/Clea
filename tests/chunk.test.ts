// Wiki chunking: a long entry is embedded as several chunks instead of
// one text cut at 8 000 characters. Small
// embedding models have short windows (EmbeddingGemma: 2k tokens), and one
// vector for a long page drowns its details. This file covers the pure
// splitter; each chunk gets its own vector, and an entry is scored by its
// best chunk.
//   node --test tests/chunk.test.ts
// Sizes: CHUNK_CHARS (2 000 characters ≈ 500–650 tokens: well inside a 2k
// window) and CHUNK_OVERLAP (200): each chunk after the first starts with
// the end of the previous one, so a sentence cut at a boundary is still
// whole in one of them.
import test from 'node:test'
import assert from 'node:assert'

import { CHUNK_CHARS, CHUNK_OVERLAP, chunkText, entryChunks } from '../src/lib/rag/chunk.ts'

const para = (n: number, len = 600) => `P${n} ` + 'word '.repeat(Math.floor((len - 4) / 5)).trim() + '.'

test('the sizes', () => {
  assert.strictEqual(CHUNK_CHARS, 2000)
  assert.strictEqual(CHUNK_OVERLAP, 200)
})

test('a short text is one chunk, unchanged', () => {
  assert.deepStrictEqual(chunkText('A short note.\n\nTwo paragraphs.'), ['A short note.\n\nTwo paragraphs.'])
  assert.deepStrictEqual(chunkText(''), [''])
})

test('paragraphs are packed whole, every chunk fits, nothing is lost, in order', () => {
  const paras = Array.from({ length: 12 }, (_, i) => para(i + 1))
  const text = paras.join('\n\n')
  const chunks = chunkText(text)
  assert.ok(chunks.length > 1)
  for (const c of chunks) assert.ok(c.length <= CHUNK_CHARS, `a chunk of ${c.length} characters`)
  // Every paragraph is whole in at least one chunk, and they come in order.
  let last = -1
  for (const p of paras) {
    const at = chunks.findIndex((c) => c.includes(p))
    assert.ok(at >= 0, `${p.slice(0, 3)} is cut or lost`)
    assert.ok(at >= last, 'out of order')
    last = at
  }
})

test('each chunk after the first starts with the end of the previous one (overlap)', () => {
  const text = Array.from({ length: 12 }, (_, i) => para(i + 1)).join('\n\n')
  const chunks = chunkText(text)
  for (let i = 1; i < chunks.length; i++) {
    const tail = chunks[i - 1].slice(-40)
    assert.ok(chunks[i].slice(0, CHUNK_OVERLAP + 40).includes(tail.trim().slice(-20)), `chunk ${i} does not overlap the previous one`)
  }
})

test('a paragraph longer than a chunk is split at sentences, then hard if it must', () => {
  const sentences = Array.from({ length: 40 }, (_, i) => `Phrase ${i} ` + 'x'.repeat(90) + '.').join(' ')
  const chunks = chunkText(sentences)
  assert.ok(chunks.length > 1)
  for (const c of chunks) assert.ok(c.length <= CHUNK_CHARS)
  // Cut between sentences: a chunk does not end in the middle of one.
  for (const c of chunks.slice(0, -1)) assert.match(c.trimEnd(), /\.$/)
  // No sentence at all: hard cuts, still within the size.
  const blob = 'a'.repeat(5000)
  const hard = chunkText(blob)
  for (const c of hard) assert.ok(c.length <= CHUNK_CHARS)
  assert.ok(hard.join('').length >= 5000)
})

test('entryChunks: the title leads every chunk; the summary rides the first', () => {
  const content = Array.from({ length: 12 }, (_, i) => para(i + 1)).join('\n\n')
  const chunks = entryChunks({ title: 'Rates and conditions', summary: 'The studio prices.', content })
  assert.ok(chunks.length > 1)
  for (const c of chunks) assert.ok(c.startsWith('Rates and conditions\n'), 'a chunk without the title')
  assert.ok(chunks[0].startsWith('Rates and conditions\nThe studio prices.\n'))
  assert.ok(!chunks[1].includes('The studio prices.'))
  for (const c of chunks) assert.ok(c.length <= CHUNK_CHARS + 'Rates and conditions\nThe studio prices.\n'.length)
  // A short entry: one chunk, title + summary + content.
  assert.deepStrictEqual(entryChunks({ title: 'T', content: 'c' }), ['T\nc'])
  assert.deepStrictEqual(entryChunks({ title: 'T', summary: 's', content: 'c' }), ['T\ns\nc'])
})

// Found in review: a long run with no sentence mark was cut every
// character (lastIndexOf's -1 counted as a cut), and the pieces were glued
// back with spaces — the text changed. Splitting must never alter the text:
// stripping each chunk's overlap gives the original back.
test('splitting never alters the text (no sentence mark, or one near the start)', () => {
  for (const text of ['a'.repeat(5000), 'Start. ' + 'b'.repeat(4500), 'x'.repeat(1900) + '. ' + 'y'.repeat(3000)]) {
    const chunks = chunkText(text)
    for (const c of chunks) assert.ok(c.length <= CHUNK_CHARS)
    assert.ok(!chunks.join('').includes('a a'), 'spaces were inserted')
    assert.ok(chunks.length <= Math.ceil(text.length / (CHUNK_CHARS - CHUNK_OVERLAP - 2)) + 1, `${chunks.length} chunks for ${text.length} characters`)
    // Rebuild: the first chunk, then each next chunk minus the overlap it repeats.
    let rebuilt = chunks[0]
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1]
      let k = Math.min(CHUNK_OVERLAP, prev.length)
      while (k > 0 && !chunks[i].startsWith(prev.slice(-k))) k--
      rebuilt += chunks[i].slice(k)
    }
    assert.strictEqual(rebuilt.replace(/\s+/g, ' '), text.replace(/\s+/g, ' '))
  }
})
