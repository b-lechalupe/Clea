// the Perplexity adapter.
//   node --test tests/web-perplexity.test.ts
// A local HTTP server plays Perplexity's Search API (POST /search, Bearer
// key, { query, max_results } → { results: [{ title, url, snippet, date? }] }).
import test from 'node:test'
import assert from 'node:assert'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { perplexityAdapter, PERPLEXITY_URL } from '../src/lib/web/perplexity.ts'
import { SearchError, type SearchConfig } from '../src/lib/web/search.ts'

type Seen = { method?: string; path?: string; auth?: string; type?: string; body?: Record<string, unknown> }
let seen: Seen = {}
/** What the fake Perplexity answers next: status + body (string = raw). */
let reply: { status: number; body: unknown; hang?: boolean } = { status: 200, body: { results: [] } }

const server = http.createServer((req, res) => {
  let data = ''
  req.on('data', (c) => (data += c))
  req.on('end', () => {
    seen = {
      method: req.method,
      path: req.url,
      auth: req.headers.authorization,
      type: req.headers['content-type'],
      body: data ? JSON.parse(data) : undefined,
    }
    if (reply.hang) return // never answers
    res.writeHead(reply.status, { 'content-type': 'application/json' })
    res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
  })
})
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
test.after(() => server.close())

const config: SearchConfig = { mode: 'provider', provider: 'perplexity', apiKey: 'pplx-secret' }
const adapter = perplexityAdapter(base)
const opts = (k = 5, signal = new AbortController().signal) => ({ k, config, signal })

test('the official address by default; id "perplexity", a turnkey provider', () => {
  assert.strictEqual(PERPLEXITY_URL, 'https://api.perplexity.ai')
  const def = perplexityAdapter()
  assert.strictEqual(def.id, 'perplexity')
  assert.strictEqual(def.mode, 'provider')
})

test('the request: POST /search, the Bearer key, JSON { query, max_results: k }', async () => {
  reply = { status: 200, body: { results: [], id: 'x' } }
  await adapter.search('price of copper', opts(7))
  assert.strictEqual(seen.method, 'POST')
  assert.strictEqual(seen.path, '/search')
  assert.strictEqual(seen.auth, 'Bearer pplx-secret')
  assert.match(seen.type ?? '', /application\/json/)
  assert.deepStrictEqual(seen.body, { query: 'price of copper', max_results: 7 })
})

test('the results: title, url, snippet, the date when given; at most k, in order', async () => {
  reply = {
    status: 200,
    body: {
      id: 'x',
      results: [
        { title: 'A', url: 'https://a.example', snippet: 'aaa', date: '2026-11-02', last_updated: '2026-11-20' },
        { title: 'B', url: 'https://b.example', snippet: 'bbb', date: null },
        { title: 'C', url: 'https://c.example', snippet: 'ccc' },
      ],
    },
  }
  const out = await adapter.search('q', opts(2))
  assert.deepStrictEqual(out, [
    { title: 'A', url: 'https://a.example', snippet: 'aaa', date: '2026-11-02' },
    { title: 'B', url: 'https://b.example', snippet: 'bbb' },
  ])
})

test('HTTP failures map to the layer\'s kinds', async () => {
  const cases: [number, SearchError['kind']][] = [
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate'],
    [400, 'bad-response'],
    [500, 'unreachable'],
    [503, 'unreachable'],
  ]
  for (const [status, kind] of cases) {
    reply = { status, body: { error: { message: 'nope', type: 'x', code: status } } }
    await assert.rejects(adapter.search('q', opts()), (e: unknown) => e instanceof SearchError && e.kind === kind, `HTTP ${status}`)
  }
})

test('an answer that is not the expected shape is a bad response', async () => {
  for (const body of ['not json', { nothing: true }, { results: [{ url: 'https://x.example' }] }]) {
    reply = { status: 200, body }
    await assert.rejects(adapter.search('q', opts()), (e: unknown) => e instanceof SearchError && e.kind === 'bad-response', JSON.stringify(body))
  }
})

test('a server that cannot be reached is "unreachable"', async () => {
  const dead = perplexityAdapter('http://127.0.0.1:9') // nothing listens on the discard port
  await assert.rejects(dead.search('q', opts()), (e: unknown) => e instanceof SearchError && e.kind === 'unreachable')
})

test('Stop aborts the request: an AbortError, not a SearchError', async () => {
  reply = { status: 200, body: {}, hang: true }
  const ac = new AbortController()
  const p = adapter.search('q', opts(5, ac.signal))
  setTimeout(() => ac.abort(), 50)
  await assert.rejects(p, (e: unknown) => (e as Error).name === 'AbortError')
})
