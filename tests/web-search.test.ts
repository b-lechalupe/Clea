// the web search layer: one tool (`web_search`), any number of
// providers behind it. Providers are adapters registered by id; the tool
// only exists on the wire when the user configured a known one
// (Perplexity for turnkey, SearXNG for self-hosted, more later under the
// same layer).
//   node --test tests/web-search.test.ts
// A fake adapter stands in for a real provider: no network here.
import test from 'node:test'
import assert from 'node:assert'

import {
  confidentialToolDefinitions,
  describeToolCall,
  executeToolCall,
  toolDefinitions,
} from '../src/lib/tools.ts'
import {
  toSearchConfig,
  formatResults,
  registerSearchAdapter,
  searchAdapter,
  SearchError,
  SNIPPET_MAX,
  type SearchConfig,
  type SearchResult,
} from '../src/lib/web/search.ts'
import { registerWebTools } from '../src/lib/web-tools.ts'

/** What the fake adapter saw, and what it will do next. */
const seen: { query?: string; k?: number; config?: SearchConfig; signal?: AbortSignal } = {}
let next: (() => Promise<SearchResult[]>) | null = null

registerSearchAdapter({
  id: 'fake',
  mode: 'provider',
  async search(query, opts) {
    seen.query = query
    seen.k = opts.k
    seen.config = opts.config
    seen.signal = opts.signal
    return next ? next() : []
  },
})

let config: SearchConfig = { mode: 'off' }
registerWebTools(() => config)

const ctx = () => ({ projectId: 'root', signal: new AbortController().signal })
const call = (args: Record<string, unknown>) => ({ id: 'c1', name: 'web_search', arguments: JSON.stringify(args) })
const names = () => toolDefinitions().map((d) => d.name)
const RESULTS: SearchResult[] = [
  { title: 'Clea — local assistant', url: 'https://example.org/clea', snippet: 'A local-first assistant.', date: '2026-11-02' },
  { title: 'Second hit', url: 'https://example.org/two', snippet: 'More text.' },
]

test('off: no web_search on the wire; a known provider: it is there', () => {
  config = { mode: 'off' }
  assert.ok(!names().includes('web_search'))
  config = { mode: 'provider', provider: 'fake', apiKey: 'k' }
  assert.ok(names().includes('web_search'))
  const def = toolDefinitions().find((d) => d.name === 'web_search')!
  const props = (def.parameters as { properties: Record<string, unknown>; required: string[] })
  assert.ok('query' in props.properties)
  assert.deepStrictEqual(props.required, ['query'])
})

test('an unknown provider id is the same as off', () => {
  config = { mode: 'provider', provider: 'nope', apiKey: 'k' }
  assert.strictEqual(searchAdapter(config), null)
  assert.ok(!names().includes('web_search'))
  config = { mode: 'off' }
  assert.strictEqual(searchAdapter(config), null)
})

test('never in a confidential conversation: it leaves the device', () => {
  config = { mode: 'provider', provider: 'fake', apiKey: 'k' }
  assert.ok(!confidentialToolDefinitions().map((d) => d.name).includes('web_search'))
})

test('the adapter gets the trimmed query, k clamped to 1..10 (default 5), the config and the turn signal', async () => {
  config = { mode: 'provider', provider: 'fake', apiKey: 'secret' }
  next = async () => RESULTS
  const c = ctx()
  await executeToolCall(call({ query: '  clea assistant  ' }), c)
  assert.strictEqual(seen.query, 'clea assistant')
  assert.strictEqual(seen.k, 5)
  assert.deepStrictEqual(seen.config, config)
  assert.ok(seen.signal, 'the adapter gets a signal')
  await executeToolCall(call({ query: 'x', k: 50 }), ctx())
  assert.strictEqual(seen.k, 10)
  await executeToolCall(call({ query: 'x', k: 0 }), ctx())
  assert.strictEqual(seen.k, 1)
})

test('the model reads numbered results: title, address, text, date when known', async () => {
  config = { mode: 'provider', provider: 'fake', apiKey: 'k' }
  next = async () => RESULTS
  const text = await executeToolCall(call({ query: 'clea' }), ctx())
  assert.match(text, /1\. Clea — local assistant/)
  assert.match(text, /https:\/\/example\.org\/clea/)
  assert.match(text, /A local-first assistant\./)
  assert.match(text, /2026-11-02/)
  assert.match(text, /2\. Second hit/)
  assert.ok(text.indexOf('Clea — local assistant') < text.indexOf('Second hit'), 'provider order kept')
})

test('long snippets are capped (the replayed history stays small)', () => {
  const long = 'a'.repeat(SNIPPET_MAX * 3)
  const text = formatResults([{ title: 'T', url: 'https://example.org', snippet: long }])
  assert.ok(!text.includes('a'.repeat(SNIPPET_MAX + 1)), 'snippet cut at SNIPPET_MAX')
  assert.ok(text.includes('…'), 'the cut is marked')
})

test('no results says so, with the query', async () => {
  config = { mode: 'provider', provider: 'fake', apiKey: 'k' }
  next = async () => []
  const text = await executeToolCall(call({ query: 'zzzz' }), ctx())
  assert.match(text, /no result/i)
  assert.match(text, /zzzz/)
})

test('an empty query is refused without calling the provider', async () => {
  config = { mode: 'provider', provider: 'fake', apiKey: 'k' }
  seen.query = undefined
  const text = await executeToolCall(call({ query: '   ' }), ctx())
  assert.strictEqual(seen.query, undefined)
  assert.match(text, /query/i)
})

test('provider failures come back as readable text, never a throw', async () => {
  config = { mode: 'provider', provider: 'fake', apiKey: 'k' }
  const cases: [SearchError['kind'], RegExp][] = [
    ['auth', /key/i],
    ['rate', /later|limit/i],
    ['unreachable', /reach/i],
    ['bad-response', /unexpected|could not read/i],
  ]
  for (const [kind, re] of cases) {
    next = async () => { throw new SearchError(kind, `boom ${kind}`) }
    const text = await executeToolCall(call({ query: 'q' }), ctx())
    assert.match(text, re, kind)
  }
  next = async () => { throw new Error('something else') }
  assert.match(await executeToolCall(call({ query: 'q' }), ctx()), /fail/i)
})

test('Stop ends the turn while a search runs', async () => {
  config = { mode: 'provider', provider: 'fake', apiKey: 'k' }
  next = () => new Promise(() => {}) // a provider that never answers
  const ac = new AbortController()
  const p = executeToolCall(call({ query: 'q' }), { projectId: 'root', signal: ac.signal })
  ac.abort()
  await assert.rejects(p, (err: Error) => err.name === 'AbortError')
})

test('the chat line says what was searched (C7b)', () => {
  assert.deepStrictEqual(describeToolCall(call({ query: 'price of copper' }), 'whatever'), { detail: 'price of copper' })
})

// The line's sources: the result addresses, read back from the
// tool's own result text, so a stored answer keeps them. Only http(s)
// addresses become links (a provider can return anything).
test('the chat line lists the sources, http(s) only, in order', () => {
  const text = formatResults([
    ...RESULTS,
    { title: 'Trap', url: 'javascript:alert(1)', snippet: 'x' },
    { title: 'Plain', url: 'http://example.net/p', snippet: 'y' },
  ])
  assert.deepStrictEqual(describeToolCall(call({ query: 'clea' }), text), {
    detail: 'clea',
    links: [
      { title: 'Clea — local assistant', url: 'https://example.org/clea' },
      { title: 'Second hit', url: 'https://example.org/two' },
      { title: 'Plain', url: 'http://example.net/p' },
    ],
  })
  // A failure or no result: the query alone, no links.
  assert.deepStrictEqual(describeToolCall(call({ query: 'clea' }), 'No results for "clea".'), { detail: 'clea' })
  assert.deepStrictEqual(describeToolCall(call({ query: 'clea' }), 'Could not reach the search service.'), { detail: 'clea' })
})

// The stored choices → the layer's config.
test('toSearchConfig: self with its address (and key when set); a stored managed choice is off', () => {
  const prefs = { mode: 'self' as const, provider: 'perplexity', apiKey: 'pplx', url: 'https://searx.lan', accepted: ['self' as const], selfKey: '' }
  assert.deepStrictEqual(toSearchConfig(prefs), { mode: 'self', provider: 'searxng', url: 'https://searx.lan' })
  assert.deepStrictEqual(toSearchConfig({ ...prefs, selfKey: 'k1' }), { mode: 'self', provider: 'searxng', url: 'https://searx.lan', key: 'k1' })
  assert.deepStrictEqual(toSearchConfig({ ...prefs, url: ' ' }), { mode: 'off' })
  assert.deepStrictEqual(toSearchConfig({ ...prefs, mode: 'provider' }), { mode: 'off' })
  assert.deepStrictEqual(toSearchConfig({ ...prefs, mode: 'off' }), { mode: 'off' })
})
