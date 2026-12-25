// The Web Worker shell of the RAG engine (search off the
// main thread so a big index never blocks the chat UI).
//
// All the math lives in engine.ts (unit-tested in Node); this file only
// moves messages and fetches the query embedding. The in-memory index is
// DERIVED data — IndexedDB stays the source of truth, and the main
// thread re-sends entries whenever they change.
//
// Scope: `search` carries the allowed namespaces and only
// those docs are scored — a foreign entry cannot end up in a result.

import { hybridSearch, type RagDoc, type RagHit } from './engine.ts'
import { embedTexts } from './embed.ts'

interface EmbedEndpoint {
  base: string
  apiKey: string
  /** Empty = no embeddings model configured: every search is lexical. */
  model: string
}

const index = new Map<string, RagDoc>()
let endpoint: EmbedEndpoint = { base: '', apiKey: '', model: '' }

// DedicatedWorkerGlobalScope is not in our lib set (DOM is); the two
// members used are identical in shape, so a narrow cast is honest here.
const scope = self as unknown as {
  onmessage: ((ev: MessageEvent) => void) | null
  postMessage(msg: unknown): void
}

scope.onmessage = async (ev: MessageEvent) => {
  const msg = ev.data as
    | { type: 'init'; endpoint: EmbedEndpoint }
    | { type: 'sync'; entries: RagDoc[] }
    | { type: 'upsert'; entry: RagDoc }
    | { type: 'remove'; id: string }
    | { type: 'search'; id?: number; query: string; k: number; namespaces: string[] }
  try {
    if (msg.type === 'init') {
      endpoint = msg.endpoint
    } else if (msg.type === 'sync') {
      index.clear()
      for (const e of msg.entries) index.set(e.id, e)
    } else if (msg.type === 'upsert') {
      index.set(msg.entry.id, msg.entry)
    } else if (msg.type === 'remove') {
      index.delete(msg.id)
    } else if (msg.type === 'search') {
      let queryEmbedding: number[] | null = null
      if (endpoint.model) {
        try {
          // A few-second deadline on the query — a hung embeddings
          // endpoint must not stall the search (and thus the chat turn);
          // the catch below already falls back to lexical.
          queryEmbedding = (await embedTexts(endpoint.base, endpoint.apiKey, endpoint.model, [msg.query], 5_000))[0] ?? null
        } catch {
          queryEmbedding = null // The endpoint is down — lexical only
        }
      }
      const docs = [...index.values()].filter((d) => msg.namespaces.includes(d.namespace))
      // Docs embedded by an older model are excluded from the
      // vector signal until the backlog re-embeds them.
      const hits: RagHit[] = hybridSearch(msg.query, docs, queryEmbedding, msg.k, endpoint.model)
      scope.postMessage({ type: 'results', ...(msg.id !== undefined ? { id: msg.id } : {}), hits })
    }
  } catch (err) {
    // A failing search reports its id, so the main thread rejects
    // only that search; an error from a non-search message has no id.
    scope.postMessage({
      type: 'error',
      ...(msg.type === 'search' && msg.id !== undefined ? { id: msg.id } : {}),
      message: err instanceof Error ? err.message : String(err),
    })
  }
}
