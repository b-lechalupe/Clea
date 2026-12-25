// the web_search tool.
//
// One tool, any number of providers behind it (web/search.ts). It is on
// the wire only while a known provider is configured (`available`), and
// never in a confidential chat: the host sees `network: true`, see
// confidentialToolDefinitions. The provider is never called on an empty
// query, and provider failures come back as readable text — the executor
// only ever throws the turn's AbortError.

import { t } from './i18n.ts'
import { registerTool, type ToolCallDescription } from './tools.ts'
import { formatResults, searchAdapter, SearchError, type SearchConfig } from './web/search.ts'

/** the line's sources, read back from the tool's own result
 *  text (formatResults: "N. title" then the address line), so the stored
 *  answer keeps them. The numbers must run 1, 2, 3… (a numbered line in
 *  a snippet does not), and only http(s) addresses survive. */
function linksFromResult(result: string): { title: string; url: string }[] | undefined {
  const links: { title: string; url: string }[] = []
  const lines = result.split('\n')
  let n = 0
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\d+)\. (.+)$/.exec(lines[i])
    if (!m || Number(m[1]) !== ++n) continue
    const url = (lines[i + 1] ?? '').trim()
    i++
    try {
      const proto = new URL(url).protocol
      if (proto === 'http:' || proto === 'https:') links.push({ title: m[2], url })
    } catch { /* not an address: the entry is dropped */ }
  }
  return links.length ? links : undefined
}

/** Readable text per SearchError kind (English: the model reads it). */
const FAILURES: Record<SearchError['kind'], string> = {
  auth: 'The search API key was rejected. Check it in the app settings.',
  rate: 'The search service is rate-limited; try again later.',
  unreachable: 'Could not reach the search service.',
  'bad-response': 'Unexpected answer from the search service; could not read the results.',
}

export function registerWebTools(getConfig: () => SearchConfig): void {
  registerTool(
    {
      name: 'web_search',
      description:
        'Search the web for current information, then answer citing the sources\u2019 addresses.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search for.' },
          k: { type: 'integer', description: 'Max results, 1–10 (default 5).' },
        },
        required: ['query'],
      },
      // The host checks this before sending the def; the function itself
      // never reaches the wire (chat.ts JSON.stringifies the request).
      available: () => searchAdapter(getConfig()) !== null,
      activity: () => t('tools.webSearch'),
      // The chat line shows the searched words; the sources,
      // when the result text carries any (a failure says nothing).
      describe: (args, result) => {
        const out: ToolCallDescription = {}
        if (typeof args.query === 'string') out.detail = args.query
        const links = linksFromResult(result)
        if (links) out.links = links
        return out
      },
    },
    async (args, ctx) => {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (!query) return 'The query is empty.'
      const adapter = searchAdapter(getConfig())
      if (!adapter) return 'Web search is not configured.'
      const raw = typeof args.k === 'number' && Number.isFinite(args.k) ? args.k : 5
      const k = Math.max(1, Math.min(10, Math.floor(raw)))
      try {
        const results = await adapter.search(query, { k, config: getConfig(), signal: ctx.signal })
        if (!results.length) return `No results for "${query}".`
        return formatResults(results)
      } catch (err) {
        if (err instanceof SearchError) return FAILURES[err.kind]
        throw err // AbortError (and nothing else the tests expect) propagates
      }
    },
    { readOnly: true, network: true },
  )
}
