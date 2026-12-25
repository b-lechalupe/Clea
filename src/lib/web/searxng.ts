// the SearXNG adapter (under the web/search.ts
// layer). Self-hosted provider: the address comes from
// the user's settings (config.url, mode 'self').
// GET <base>/search?q=…&format=json → { query, results: [{ url, title,
// content, publishedDate? / pubdate? }], … }.
// An optional pre-shared key (config.key) rides as
// `Authorization: Bearer <key>` (trimmed) — no header when unset, never
// an empty one. Errors: 401 → auth (rejected key), 403 →
// bad-response (JSON format not enabled — the usual cause; the message
// says so), other 4xx → bad-response, 429 → rate, 5xx and network
// failure → unreachable, a reply of the wrong shape → bad-response.
// Rows without a string url/title are skipped (SearXNG rows vary by
// engine) — not fatal, unlike Perplexity. The turn's AbortError is
// never wrapped. Setup: docs/SEARXNG.md.

import { registerSearchAdapter, SearchError, type SearchAdapter, type SearchConfig, type SearchResult } from './search.ts'

export function searxngAdapter(): SearchAdapter {
  return {
    id: 'searxng',
    mode: 'self',
    async search(query, opts: { k: number; config: SearchConfig; signal: AbortSignal }): Promise<SearchResult[]> {
      const base = opts.config.mode === 'self' ? opts.config.url : ''
      let u: URL
      try {
        u = new URL(base)
      } catch {
        throw new SearchError('unreachable', `no usable SearXNG address: ${base || '(empty)'}`)
      }
      u.pathname = u.pathname.replace(/\/+$/, '') + '/search'
      u.searchParams.set('q', query)
      u.searchParams.set('format', 'json')
      const key = opts.config.mode === 'self' ? (opts.config.key?.trim() ?? '') : ''
      const headers = key ? { Authorization: `Bearer ${key}` } : undefined
      let res: Response
      try {
        res = await fetch(u, { signal: opts.signal, headers })
      } catch (err) {
        // The turn's Stop stays an AbortError, never wrapped.
        if ((err as Error)?.name === 'AbortError') throw err
        throw new SearchError('unreachable', err instanceof Error ? err.message : String(err))
      }
      if (!res.ok) {
        if (res.status === 401)
          throw new SearchError('auth', 'SearXNG rejected the access key (401)')
        if (res.status === 429)
          throw new SearchError('rate', 'SearXNG rate limit (HTTP 429 — server.limiter is on)')
        if (res.status < 500)
          throw new SearchError(
            'bad-response',
            res.status === 403
              ? 'SearXNG refused the request (403) — enable `json` in search.formats (settings.yml: search.formats: [html, json])'
              : `SearXNG error HTTP ${res.status}`,
          )
        throw new SearchError('unreachable', `SearXNG error HTTP ${res.status}`)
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
          || typeof (r as Record<string, unknown>).url !== 'string'
          || typeof (r as Record<string, unknown>).title !== 'string')
          continue // rows vary by engine — skip, don't fail
        const { url, title, content } = r as { url: string; title: string; content?: unknown }
        const published = (r as { publishedDate?: unknown; pubdate?: unknown })
        const when = typeof published.publishedDate === 'string' && published.publishedDate
          ? published.publishedDate
          : typeof published.pubdate === 'string' && published.pubdate
            ? published.pubdate
            : ''
        out.push(when ? { title, url, snippet: typeof content === 'string' ? content : '', date: when.slice(0, 10) } : { title, url, snippet: typeof content === 'string' ? content : '' })
        if (out.length >= opts.k) break
      }
      return out
    },
  }
}

export function registerSearxng(): void {
  registerSearchAdapter(searxngAdapter())
}
