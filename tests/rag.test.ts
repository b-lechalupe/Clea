// The RAG engine: hybrid scoring + the embeddings client.
//   node --test tests/rag.test.ts
// The pure engine (engine.ts) runs directly in Node — that is the whole
// point of keeping it DOM-free. The embeddings client is exercised
// against the stub endpoint, which answers deterministic 3-d vectors.
import test from 'node:test'
import assert from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tokenize, cosine, lexicalScores, hybridSearch, makeSnippet } from '../src/lib/rag/engine.ts'
import { embeddingsUrl, embedTexts } from '../src/lib/rag/embed.ts'
import type { RagDoc } from '../src/lib/rag/engine.ts'

const DOCS: RagDoc[] = [
  { id: 'a', namespace: 'root', title: 'Marseille weather', content: 'The sea breeze keeps summers mild. Mistral in spring.', tags: ['climate'] },
  { id: 'b', namespace: 'root', title: 'Pricing grid', content: 'Identity 3500, website 6000, advice 90 per hour.', tags: ['billing'] },
  { id: 'c', namespace: 'p1', title: 'Client — Laurent', content: 'Follow-up sent on the 22nd. Budget fixed.', tags: ['client'] },
]

test('tokenize: lowercase, accents kept, apostrophes split, noise dropped', () => {
  assert.deepStrictEqual(tokenize("L'Été d'Alex"), ['été', 'alex'])
  assert.deepStrictEqual(tokenize('The quick THE fox'), ['quick', 'fox'])
  assert.deepStrictEqual(tokenize('and of the to in'), [])
})

test('cosine: 1 for identical, 0 for orthogonal or zero', () => {
  assert.ok(Math.abs(cosine([1, 2, 3], [2, 4, 6]) - 1) < 1e-9)
  assert.strictEqual(cosine([1, 0], [0, 1]), 0)
  assert.strictEqual(cosine([0, 0], [1, 1]), 0)
})

test('lexical: title hit outranks content hit; no match = 0', () => {
  const scores = lexicalScores('weather', DOCS)
  assert.ok((scores.get('a') ?? 0) > 0)
  assert.strictEqual(scores.get('b') ?? 0, 0)
  const titleOnly: RagDoc[] = [
    { id: 't', namespace: 'root', title: 'Weather', content: 'nothing relevant here at all', tags: [] },
    // 3 content hits, but the doc is long enough that the length damping
    // makes the single ×3 title hit win.
    { id: 'c2', namespace: 'root', title: 'Other', content: 'weather weather weather and a lot more filler words to dilute the density', tags: [] },
  ]
  const s2 = lexicalScores('weather', titleOnly)
  assert.ok((s2.get('t') ?? 0) > (s2.get('c2') ?? 0))
})

test('hybrid without embeddings = lexical ranking, top-k, zeros dropped', () => {
  const hits = hybridSearch('weather', DOCS, null, 5)
  assert.deepStrictEqual(hits.map((h) => h.id), ['a'])
  assert.ok(hits[0].snippet.length > 0)
  const limited = hybridSearch('weather sent', DOCS, null, 1)
  assert.strictEqual(limited.length, 1)
})

test('hybrid with embeddings: a doc with no lexical match surfaces via its vector', () => {
  const withVec: RagDoc[] = DOCS.map((d) => ({
    ...d,
    // orthogonal basis: the query vector [0,0,1] matches c perfectly and
    // nothing else — so c can ONLY be found through the vector signal.
    embeddings: [d.id === 'a' ? [0, 1, 0] : d.id === 'b' ? [1, 0, 0] : [0, 0, 1]],
  }))
  const lexicalOnly = hybridSearch('marseille', withVec, null, 5)
  assert.deepStrictEqual(lexicalOnly.map((h) => h.id), ['a']) // title hit only
  const hybrid = hybridSearch('marseille', withVec, [0, 0, 1], 5)
  // a (lexical) and c (vector) both score, b (zero on both) is dropped.
  assert.deepStrictEqual(hybrid.map((h) => h.id).sort(), ['a', 'c'])
})

test('A vector from another model or another length gets no vector score', () => {
  // All three docs have the PERFECT vector for the query but share no
  // lexical term — the only thing separating them is the guard.
  const docs: RagDoc[] = [
    { id: 'same', namespace: 'root', title: 'Alpha', content: 'no shared terms', tags: [], embeddings: [[0, 0, 1]], embeddingModel: 'm1' },
    { id: 'other-model', namespace: 'root', title: 'Beta', content: 'no shared terms', tags: [], embeddings: [[0, 0, 1]], embeddingModel: 'm2' },
    { id: 'other-length', namespace: 'root', title: 'Gamma', content: 'no shared terms', tags: [], embeddings: [[0, 1]], embeddingModel: 'm1' },
  ]
  const hits = hybridSearch('zebra', docs, [0, 0, 1], 5, 'm1')
  assert.deepStrictEqual(hits.map((h) => h.id), ['same'])
  assert.strictEqual(hits[0].score, 0.5) // cosine only, lexical 0
})

// An entry carries one vector per chunk;
// its vector score is its BEST chunk's cosine — no sum, no bonus for
// several matching chunks (max keeps a long entry from
// shadowing other relevant ones), and it is still ONE result.
test('An entry is scored by its best chunk, once', () => {
  const docs: RagDoc[] = [
    // The match is in the THIRD chunk (the end of a long page).
    { id: 'long', namespace: 'root', title: 'Long', content: 'no shared terms', tags: [], embeddings: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], embeddingModel: 'm' },
    // Three chunks that all match perfectly…
    { id: 'triple', namespace: 'root', title: 'Triple', content: 'no shared terms', tags: [], embeddings: [[0, 0, 1], [0, 0, 1], [0, 0, 1]], embeddingModel: 'm' },
    // …score exactly like one chunk that matches perfectly.
    { id: 'single', namespace: 'root', title: 'Single', content: 'no shared terms', tags: [], embeddings: [[0, 0, 1]], embeddingModel: 'm' },
    { id: 'none', namespace: 'root', title: 'None', content: 'no shared terms', tags: [], embeddings: [[1, 0, 0], [0, 1, 0]], embeddingModel: 'm' },
  ]
  const hits = hybridSearch('zebra', docs, [0, 0, 1], 10, 'm')
  assert.deepStrictEqual(hits.map((h) => h.id).sort(), ['long', 'single', 'triple'])
  const score = (id: string) => hits.find((h) => h.id === id)!.score
  assert.strictEqual(score('triple'), score('single'))
  assert.strictEqual(score('long'), score('single'))
  assert.strictEqual(new Set(hits.map((h) => h.id)).size, hits.length, 'one result per entry')
})

test('makeSnippet: strips markdown, truncates with an ellipsis', () => {
  assert.strictEqual(makeSnippet('# Title\n\nSome **bold** text.'), 'Title Some bold text.')
  const long = makeSnippet('x '.repeat(200).trim())
  assert.ok(long.length <= 140 && long.endsWith('…'))
})

// ---- the embeddings client, against the stub -------------------------------

const STUB = fileURLToPath(new URL('./stub-server.mjs', import.meta.url))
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
  throw new Error('stub on port never came up')
}

test('embeddingsUrl: /v1 is added once, scheme is optional', () => {
  assert.strictEqual(embeddingsUrl('localhost:12434'), 'http://localhost:12434/v1/embeddings')
  assert.strictEqual(embeddingsUrl('http://h:1/v1/'), 'http://h:1/v1/embeddings')
  assert.strictEqual(embeddingsUrl('https://h:1/v1'), 'https://h:1/v1/embeddings')
})

test('embedTexts: one vector per input, in order, deterministic', async () => {
  const stub = await startStub(8801)
  try {
    const base = 'http://127.0.0.1:8801'
    const vectors = await embedTexts(base, '', 'stub-embed-model', ['hello world', 'hello world', 'goodbye'])
    assert.strictEqual(vectors.length, 3)
    assert.deepStrictEqual(vectors[0], vectors[1]) // same text => same vector
    assert.notDeepStrictEqual(vectors[0], vectors[2])
    // the stub's contract: [word count, char count, char-code sum]
    assert.strictEqual(vectors[0][0], 2)
    assert.strictEqual(vectors[0][1], 'hello world'.length)
  } finally {
    stub.kill()
  }
})

test('embedTexts: an unreachable endpoint throws a readable error', async () => {
  await assert.rejects(
    embedTexts('http://127.0.0.1:1', '', 'm', ['x']),
    /is the server running and reachable\?/,
  )
})
