// the web search layer. No Vue, no store:
// adapters register themselves by id, the host picks one from the user's
// config, and the `web_search` tool (web-tools.ts) runs it. New providers
// (Perplexity, SearXNG, later others) plug in under this layer.

export interface SearchResult {
  title: string
  url: string
  snippet: string
  date?: string
}

/** The user's web search choices (settings.webSearch): kept per
 *  device and holds BOTH modes' fields at once, so switching back and
 *  forth never loses the key or the address. */
export interface WebSearchPrefs {
  mode: 'off' | 'provider' | 'self'
  provider: string
  apiKey: string
  url: string
  /** Optional pre-shared key for a private self-hosted instance. */
  selfKey: string
  /** modes that already showed their disclosure — they switch at once. */
  accepted: ('provider' | 'self')[]
}

export const defaultWebSearchPrefs: WebSearchPrefs = {
  mode: 'off',
  provider: 'perplexity',
  apiKey: '',
  url: '',
  selfKey: '',
  accepted: [],
}

/** What the user configured in settings (per-device: it holds a key or a
 *  local address, so it must never sync — see stores/settings.ts). */
export type SearchConfig =
  | { mode: 'off' }
  | { mode: 'provider'; provider: string; apiKey: string }
  | { mode: 'self'; provider: string; url: string; key?: string }

/** The layer's config, derived from the user's choices: off while the
 *  address (self) is blank. A stored "provider" mode (CORS) is treated
 *  as off — the prefs are kept for the Tauri version.
 *
 *  A mode this DEVICE has not accepted is off, whatever the sync brought in:
 *  the consent is given by a human, on this screen, so a mode
 *  that arrived by sync waits for it instead of searching on its own. */
export function toSearchConfig(prefs: WebSearchPrefs): SearchConfig {
  if (prefs.mode !== 'off' && !prefs.accepted.includes(prefs.mode)) return { mode: 'off' }
  if (prefs.mode === 'self')
    return prefs.url.trim()
      ? { mode: 'self', provider: 'searxng', url: prefs.url, ...(prefs.selfKey.trim() ? { key: prefs.selfKey } : {}) }
      : { mode: 'off' }
  return { mode: 'off' }
}

/** One provider. `search` must reject with a SearchError for provider
 *  failures and honour opts.signal (the turn's Stop). */
export interface SearchAdapter {
  id: string
  mode: 'provider' | 'self'
  search(
    query: string,
    opts: { k: number; config: SearchConfig; signal: AbortSignal },
  ): Promise<SearchResult[]>
}

/** What went wrong with the provider; adapters map transport/HTTP errors
 *  to it and the tool maps it to readable text. */
export type SearchErrorKind = 'auth' | 'rate' | 'unreachable' | 'bad-response'

export class SearchError extends Error {
  readonly kind: SearchErrorKind
  constructor(kind: SearchErrorKind, message: string) {
    super(message)
    this.name = 'SearchError'
    this.kind = kind
  }
}

const adapters: SearchAdapter[] = []

export function registerSearchAdapter(adapter: SearchAdapter): void {
  adapters.push(adapter)
}

/** The adapter for the current config, or null (off, or a provider id no
 *  adapter registered for — an unknown id is the same as off). */
export function searchAdapter(config: SearchConfig): SearchAdapter | null {
  if (config.mode === 'off') return null
  return adapters.find((a) => a.id === config.provider && a.mode === config.mode) ?? null
}

/** Snippets are capped so replayed tool results stay small in history. */
export const SNIPPET_MAX = 500

/** What the MODEL reads: numbered, provider order kept, English like the
 *  other tools' results. */
export function formatResults(results: SearchResult[]): string {
  return results
    .map((r, i) => {
      const snippet = r.snippet.length > SNIPPET_MAX ? r.snippet.slice(0, SNIPPET_MAX) + '…' : r.snippet
      const date = r.date ? `\n   ${r.date}` : ''
      return `${i + 1}. ${r.title}\n   ${r.url}\n   ${snippet}${date}`
    })
    .join('\n')
}
