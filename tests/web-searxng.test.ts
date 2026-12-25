// the SearXNG adapter.
//   node --test tests/web-searxng.test.ts
// A local HTTP server plays a self-hosted SearXNG (GET <base>/search?q=…&
// format=json → { query, results: [{ url, title, content, engine,
// publishedDate? }], … }); 403 when the JSON format is not enabled.
import test from 'node:test'
import assert from 'node:assert'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { searxngAdapter } from '../src/lib/web/searxng.ts'
import { SearchError, type SearchConfig } from '../src/lib/web/search.ts'

let seen: { method?: string; url?: string; auth?: string } = {}
let reply: { status: number; body: unknown; hang?: boolean } = { status: 200, body: { results: [] } }

const server = http.createServer((req, res) => {
  seen = { method: req.method, url: req.url, auth: req.headers.authorization }
  if (reply.hang) return
  res.writeHead(reply.status, { 'content-type': 'application/json' })
  res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
})
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
test.after(() => server.close())

const adapter = searxngAdapter()
const cfg = (url = base): SearchConfig => ({ mode: 'self', provider: 'searxng', url })
const opts = (k = 5, url = base, signal = new AbortController().signal) => ({ k, config: cfg(url), signal })

test('id "searxng", a self-hosted provider', () => {
  assert.strictEqual(adapter.id, 'searxng')
  assert.strictEqual(adapter.mode, 'self')
})

test('the request: GET <address>/search with q and format=json, no key', async () => {
  reply = { status: 200, body: { query: 'x', results: [] } }
  await adapter.search('price of copper & co', opts())
  assert.strictEqual(seen.method, 'GET')
  const u = new URL(seen.url!, base)
  assert.strictEqual(u.pathname, '/search')
  assert.strictEqual(u.searchParams.get('q'), 'price of copper & co')
  assert.strictEqual(u.searchParams.get('format'), 'json')
  assert.strictEqual(seen.auth, undefined)
})

test('an address with a path or a trailing slash works', async () => {
  reply = { status: 200, body: { results: [] } }
  await adapter.search('q', opts(5, `${base}/searx/`))
  assert.strictEqual(new URL(seen.url!, base).pathname, '/searx/search')
  await adapter.search('q', opts(5, `${base}/searx`))
  assert.strictEqual(new URL(seen.url!, base).pathname, '/searx/search')
})

test('the results: title, url, content as the snippet, the day of publishedDate; at most k', async () => {
  reply = {
    status: 200,
    body: {
      query: 'q',
      results: [
        { url: 'https://a.example', title: 'A', content: 'aaa', engine: 'duckduckgo', publishedDate: '2026-11-02T08:30:00' },
        { url: 'https://b.example', title: 'B', content: '', engine: 'bing', publishedDate: null },
        { url: 'https://c.example', title: 'C', content: 'ccc', engine: 'qwant' },
      ],
      answers: [],
      suggestions: [],
    },
  }
  const out = await adapter.search('q', opts(2))
  assert.deepStrictEqual(out, [
    { title: 'A', url: 'https://a.example', snippet: 'aaa', date: '2026-11-02' },
    { title: 'B', url: 'https://b.example', snippet: '' },
  ])
})

test('a result without an address or a title is skipped, not fatal', async () => {
  reply = { status: 200, body: { results: [{ title: 'no url', content: 'x' }, { url: 'https://ok.example', title: 'OK', content: 'y' }, { url: 'https://untitled.example', content: 'z' }] } }
  const out = await adapter.search('q', opts())
  assert.deepStrictEqual(out.map((r) => r.url), ['https://ok.example'])
})

test('failures map to the layer\'s kinds (403 = the JSON format is not enabled)', async () => {
  const cases: [number, SearchError['kind']][] = [
    [403, 'bad-response'],
    [404, 'bad-response'],
    [429, 'rate'],
    [500, 'unreachable'],
    [502, 'unreachable'],
  ]
  for (const [status, kind] of cases) {
    reply = { status, body: '<html>nope</html>' }
    await assert.rejects(adapter.search('q', opts()), (e: unknown) => e instanceof SearchError && e.kind === kind, `HTTP ${status}`)
  }
  reply = { status: 403, body: 'Forbidden' }
  await assert.rejects(adapter.search('q', opts()), (e: unknown) => e instanceof SearchError && /json/i.test(e.message), '403 names the JSON format')
})

test('an answer that is not SearXNG JSON is a bad response', async () => {
  for (const body of ['<html>a search page</html>', { nothing: true }]) {
    reply = { status: 200, body }
    await assert.rejects(adapter.search('q', opts()), (e: unknown) => e instanceof SearchError && e.kind === 'bad-response', JSON.stringify(body))
  }
})

test('no address, or nothing listening there: "unreachable"', async () => {
  await assert.rejects(adapter.search('q', opts(5, '')), (e: unknown) => e instanceof SearchError && e.kind === 'unreachable')
  await assert.rejects(adapter.search('q', opts(5, 'http://127.0.0.1:9')), (e: unknown) => e instanceof SearchError && e.kind === 'unreachable')
})

test('Stop aborts the request: an AbortError, not a SearchError', async () => {
  reply = { status: 200, body: {}, hang: true }
  const ac = new AbortController()
  const p = adapter.search('q', opts(5, base, ac.signal))
  setTimeout(() => ac.abort(), 50)
  await assert.rejects(p, (e: unknown) => (e as Error).name === 'AbortError')
})

// A private instance behind a pre-shared key —
// sent as `Authorization: Bearer <key>` when the user set one, never an
// empty header. A rejected key (401) is an auth failure.
test('the access key rides as a Bearer token; none when blank', async () => {
  reply = { status: 200, body: { results: [] } }
  await adapter.search('q', { k: 5, config: { mode: 'self', provider: 'searxng', url: base, key: 's3cret' }, signal: new AbortController().signal })
  assert.strictEqual(seen.auth, 'Bearer s3cret')
  await adapter.search('q', { k: 5, config: { mode: 'self', provider: 'searxng', url: base, key: '  ' }, signal: new AbortController().signal })
  assert.strictEqual(seen.auth, undefined)
  reply = { status: 401, body: 'Unauthorized' }
  await assert.rejects(adapter.search('q', opts()), (e: unknown) => e instanceof SearchError && e.kind === 'auth')
})
