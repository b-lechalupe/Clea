// Browser feature detection.
//
// Before the app loads we verify the browser APIs Clea depends on.
// If any is missing we show a clear error screen instead of a broken app.
// Target: modern evergreen browsers only — this is a courtesy check, not a
// compatibility layer.

interface FeatureCheck {
  /** Human-readable name (English; the error screen lists these raw). */
  name: string
  /** Returns true if the feature is usable in this browser. */
  probe: () => boolean
}

const checks: FeatureCheck[] = [
  {
    // Local database for all persistence (conversations, wiki, settings).
    name: 'IndexedDB (local database)',
    probe: () => typeof indexedDB !== 'undefined' && indexedDB !== null,
  },
  {
    // Talking to the LLM endpoint + SSE streaming of responses.
    name: 'fetch() with streaming',
    probe: () => typeof fetch !== 'undefined' && typeof ReadableStream !== 'undefined',
  },
  {
    // RAG engine: embeddings and search run in a Web Worker
    // (`src/lib/rag/rag.ts`) so a big index never blocks the chat UI.
    // The probe guards that worker — no browser without Web Workers.
    name: 'Web Workers',
    probe: () => typeof Worker !== 'undefined',
  },
]

/** Run all probes; returns the names of the missing features (empty = OK). */
export function missingFeatures(): string[] {
  return checks.filter((c) => !c.probe()).map((c) => c.name)
}
