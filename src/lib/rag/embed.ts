// The embeddings client: POST /v1/embeddings on the
// user-configured embeddings endpoint (which may differ from the main
// one, or default to it). Same URL conventions as the chat client.
//
// Runs on the main thread AND in the worker: the mixed-content check is
// window-guarded inside assertNotMixedContent, so a worker call simply
// skips it.

import { assertNotMixedContent, buildBaseUrl } from '../llm.ts'

/** The URL of `POST /embeddings` for a base (handles a trailing /v1). */
export function embeddingsUrl(base: string): string {
  const b = buildBaseUrl(base)
  return (/\/v1\/?$/.test(b) ? b : b + '/v1') + '/embeddings'
}

/** Embed a list of texts; resolves one vector per input, in order.
 *  Throws Error with a short human-readable reason on any failure — the
 *  caller decides the fallback (lexical-only search).
 *
 *  The request carries a deadline, because a host that hangs on
 *  connect would otherwise stall every caller forever — most damagingly
 *  the search path, where a pending query froze the whole chat turn.
 *  10s default (probe, background flush); callers pass shorter (query)
 *  or longer (flush batches on a slow local model) as they see fit. */
export async function embedTexts(
  base: string,
  apiKey: string,
  model: string,
  texts: string[],
  timeoutMs = 10_000,
): Promise<number[][]> {
  assertNotMixedContent(base)
  const key = apiKey.trim()
  let response: Response
  try {
    response = await fetch(embeddingsUrl(base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)} (is the server running and reachable?)`)
  }
  if (!response.ok) {
    throw new Error(`embeddings: server answered ${response.status} ${response.statusText}`)
  }
  const body = (await response.json()) as { data?: Array<{ embedding?: number[]; index?: number }> }
  const out: number[][] = new Array(texts.length).fill([])
  for (const row of body.data ?? []) {
    if (row.embedding?.length) out[row.index ?? 0] = row.embedding
  }
  if (out.some((v) => !v.length)) {
    throw new Error('embeddings: the server returned no vector for one of the texts')
  }
  return out
}
