// the Perplexity Search adapter (under the
// web/search.ts layer). Turnkey provider: Bearer key.
// POST <base>/search, body { query, max_results } → { results: [{ title,
// url, snippet, date? }], id }. Errors: 401/403 → auth, 429 → rate, other
// 4xx and a reply of the wrong shape → bad-response, 5xx and network
// failure → unreachable. The turn's AbortError is never wrapped.
// localStorage['clea.perplexityUrl'] overrides the address (dev/tests).

import { registerSearchAdapter, SearchError, type SearchAdapter, type SearchConfig, type SearchResult } from './search.ts'

export const PERPLEXITY_URL = 'https://api.perplexity.ai'

/** What the provider's error body says, for logs (never shown to the
 *  model as is — web-tools maps the kind to its own text). */
async function providerMessage(res: Response): Promise<string> {
  try {
    const body: unknown = await res.json()
    if (body && typeof body === 'object' && 'error' in body) {
      const err = (body as { error?: unknown }).error
      if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string')
        return (err as { message: string }).message
    }
  } catch {
    /* no JSON body */
  }
  return `HTTP ${res.status}`
}

export function perplexityAdapter(base = PERPLEXITY_URL): SearchAdapter {
  return {
    id: 'perplexity',
    mode: 'provider',
    async search(query, opts: { k: number; config: SearchConfig; signal: AbortSignal }): Promise<SearchResult[]> {
      if (opts.config.mode !== 'provider') throw new SearchError('bad-response', 'perplexity needs a provider config')
      let res: Response
      try {
        res = await fetch(base + '/search', {
          method: 'POST',
          headers: { Authorization: `Bearer ${opts.config.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, max_results: opts.k }),
          signal: opts.signal,
        })
      } catch (err) {
        // The turn's Stop stays an AbortError, never wrapped.
        if ((err as Error)?.name === 'AbortError') throw err
        throw new SearchError('unreachable', err instanceof Error ? err.message : String(err))
      }
      if (!res.ok) {
        const kind = res.status === 401 || res.status === 403 ? 'auth'
          : res.status === 429 ? 'rate'
          : res.status < 500 ? 'bad-response'
          : 'unreachable'
        throw new SearchError(kind, await providerMessage(res))
      }
      let body: unknown
      try {
        body = await res.json()
      } catch {
        throw new SearchError('bad-response', 'reply is not JSON')
      }
      const results = body && typeof body === 'object' ? (body as { results?: unknown }).results : undefined
      if (!Array.isArray(results)) throw new SearchError('bad-response', 'reply has no results array')
      const out: SearchResult[] = []
      for (const r of results) {
        if (!r || typeof r !== 'object'
          || typeof (r as Record<string, unknown>).title !== 'string'
          || typeof (r as Record<string, unknown>).url !== 'string'
          || typeof (r as Record<string, unknown>).snippet !== 'string')
          throw new SearchError('bad-response', 'a result lacks title/url/snippet')
        const { title, url, snippet, date } = r as { title: string; url: string; snippet: string; date?: unknown }
        out.push(typeof date === 'string' && date ? { title, url, snippet, date } : { title, url, snippet })
        if (out.length >= opts.k) break
      }
      return out
    },
  }
}

export function registerPerplexity(): void {
  const override = typeof localStorage !== 'undefined' ? localStorage.getItem('clea.perplexityUrl') : null
  registerSearchAdapter(perplexityAdapter(override ?? PERPLEXITY_URL))
}
