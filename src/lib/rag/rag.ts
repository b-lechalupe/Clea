// Main-thread facade of the RAG engine.
//
// Scope is enforced here: searchWiki only ever sends
// namespaces the session may touch, and the worker never returns
// anything outside them.
//
// Embeddings are best-effort: entries are persisted immediately, then
// embedded in the background: every chunk of the entry gets its own
// vector (chunk.ts). "Pending" is DERIVED — an
// entry whose vectors are missing, came from another model, or are in
// the previous single-`vector` shape. A closed app loses nothing: there
// is no cron by design (no server), the next boot re-derives the
// backlog and flushes it.

import { db } from '../db.ts'
import type { WikiRow } from '../db.ts'
import { buildBaseUrl } from '../llm.ts'
import { useSettingsStore } from '../../stores/settings.ts'
import { embedTexts } from './embed.ts'
import { entryChunks } from './chunk.ts'
import type { RagDoc, RagHit } from './engine.ts'

const EMBED_BATCH = 8

let worker: Worker | null = null
/** Set once the worker's index holds the DB contents (boot race guard:
 *  a search before the index arrives would silently answer "no results"). */
let indexReady: Promise<void> | null = null
/** Pending searches, keyed by request id: each search posts an
 *  id and its `results` (or per-search `error`) reply echoes it, so a
 *  slow search (the worker awaits its query embedding) can finish after
 *  another without swapping results. */
let reqId = 0
const waiters = new Map<number, { resolve: (hits: RagHit[]) => void; reject: (err: Error) => void }>()

/** A search that will never get its `results` reply must not hang
 *  its caller forever. An `error` WITHOUT an id (the worker itself
 *  failed) — or the worker crashing outright — settles EVERY pending
 *  waiter; a per-search error (with an id) is handled in onmessage and
 *  rejects that one search only. */
function settleWaiters(err: Error): void {
  for (const w of waiters.values()) w.reject(err)
  waiters.clear()
}
let flushing = false
/** A flush was requested (an entry changed) while one was already
 *  running — run the backlog once more so the new text gets embedded
 *  without waiting for the next boot. */
let rerun = false

/** An entry needs (re-)embedding when it has no embedding, its
 *  vectors came from another model, or they are in the previous shape
 *  (a single `vector`, no `vectors` array — re-embedded as-is, no
 *  migration). `Array.isArray` because old rows carry no `vectors` at
 *  all even though the type says they must. */
function isPending(r: WikiRow, model: string): boolean {
  return !r.embedding || r.embedding.model !== model || !Array.isArray(r.embedding.vectors)
}

function asDoc(e: WikiRow): RagDoc {
  return {
    id: e.id,
    namespace: e.namespace,
    title: e.title,
    content: e.content,
    tags: e.tags,
    // Only the new shape has chunk vectors the search engine can
    // score; an older row is sent without them (and stays pending).
    ...(e.embedding && Array.isArray(e.embedding.vectors)
      ? { embeddings: e.embedding.vectors, embeddingModel: e.embedding.model }
      : {}),
  }
}

// A local create/update must not wait for the next boot to be
// semantically searchable — every syncEntry schedules a flush, debounced
// so a burst of tool calls makes one pass. (Deletions don't schedule: a
// removed row is not pending.)
let flushTimer: ReturnType<typeof setTimeout> | null = null
function scheduleFlush(): void {
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = setTimeout(() => {
    flushTimer = null
    void ensurePendingEmbeddings()
  }, 500)
}

/** Start the worker, load the index, kick the background embedding
 *  flush. Idempotent; call once on app boot (App.vue). */
export function startRag(): void {
  if (worker) return
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (ev: MessageEvent) => {
    const data = ev.data
    if (data?.type === 'results') {
      const w = waiters.get(data.id as number)
      // Unknown id: stale reply for a settled search — ignore.
      if (w) { waiters.delete(data.id); w.resolve(data.hits as RagHit[]) }
    } else if (data?.type === 'error') {
      console.warn('[clea] rag worker:', data.message)
      const err = new Error(data.message ?? 'RAG worker error')
      if (typeof data.id === 'number') {
        const w = waiters.get(data.id)
        if (w) { waiters.delete(data.id); w.reject(err) }
      } else settleWaiters(err)
    }
  }
  // A crashed worker replies to nothing — free the pending searches.
  worker.onerror = () => settleWaiters(new Error('RAG worker crashed'))
  worker.postMessage({ type: 'init', endpoint: endpointConfig() })
  indexReady = (async () => {
    const rows = await db.wiki.toArray()
    worker?.postMessage({ type: 'sync', entries: rows.map(asDoc) })
  })()
  void ensurePendingEmbeddings()
}

/** The current embeddings endpoint from settings. */
function endpointConfig() {
  const s = useSettingsStore().settings
  return {
    base: buildBaseUrl(s.embeddingsUrl || s.endpointUrl),
    apiKey: s.apiKey,
    model: s.embeddingsModel,
  }
}

/** Settings were saved: re-send the embeddings endpoint to the worker
 *  and re-derive the backlog with the (possibly new) model — so a change
 *  in the settings gate takes effect without a reload. Before
 *  RAG has booted this simply starts it: startRag reads fresh settings. */
export function reconfigureRag(): void {
  if (!worker) {
    startRag()
    return
  }
  worker.postMessage({ type: 'init', endpoint: endpointConfig() })
  void ensurePendingEmbeddings()
}

/** The DB was rewritten from outside (a sync session): reload the whole
 *  worker index from Dexie and re-embed whatever arrived without a local
 *  vector (a peer's vector is useless if it came from another model —
 *  "pending" is derived, see the header). No-op until RAG has booted:
 *  then the index is built from the same DB rows anyway. */
export function refreshRag(): void {
  if (!worker) return
  void (async () => {
    const rows = await db.wiki.toArray()
    worker?.postMessage({ type: 'sync', entries: rows.map(asDoc) })
  })()
  void ensurePendingEmbeddings()
}

/** One entry changed (create/update from the UI or a tool): keep the
 *  worker index in step without resending everything, and schedule the
 *  background flush so the (dropped or missing) vector comes back this
 *  session, not at the next boot. */
export async function syncEntry(id: string): Promise<void> {
  const row = await db.wiki.get(id)
  if (!row) {
    if (worker) worker.postMessage({ type: 'remove', id })
    return
  }
  if (worker) worker.postMessage({ type: 'upsert', entry: asDoc(row) })
  scheduleFlush()
}

/** hybrid search over the allowed namespaces only. */
export async function searchWiki(query: string, k: number, namespaces: string[]): Promise<RagHit[]> {
  if (!worker || !indexReady) return []
  await indexReady
  const id = ++reqId
  return new Promise((resolve, reject) => {
    waiters.set(id, { resolve, reject })
    worker!.postMessage({ type: 'search', id, query, k, namespaces })
  })
}

/** Flush the derived backlog: entries whose vectors are missing, from
 *  another model, or in the previous shape get re-embedded — a flush sends
 *  every chunk of each pending entry (entryChunks), at most
 *  EMBED_BATCH texts per request (chunks of several entries share a
 *  request), in the background. A failure (endpoint down, …) just
 *  leaves the rest pending — retried at the next boot. */
export async function ensurePendingEmbeddings(): Promise<void> {
  if (flushing) {
    // An entry changed mid-flush — the pass below must run again or
    // its vector waits for the next boot.
    rerun = true
    return
  }
  const s = useSettingsStore().settings
  if (!s.embeddingsModel) return // Lexical only, nothing to do
  flushing = true
  try {
    const base = buildBaseUrl(s.embeddingsUrl || s.endpointUrl)
    const rows = await db.wiki.toArray()
    const pending = rows.filter((r) => isPending(r, s.embeddingsModel))
    // One request slot per CHUNK, not per entry — the flat list is
    // the whole backlog's chunks in order, batched at EMBED_BATCH.
    const flat: { row: WikiRow; chunk: string }[] = []
    for (const r of pending) for (const c of entryChunks(r)) flat.push({ row: r, chunk: c })
    const got = new Map<string, number[][]>()
    for (let i = 0; i < flat.length; i += EMBED_BATCH) {
      const batch = flat.slice(i, i + EMBED_BATCH)
      // Background path: a longer deadline than the query (a batch of 8
      // long texts on a slow local model is legitimate); a failure just
      // leaves the batch pending for the next trigger.
      const vectors = await embedTexts(base, s.apiKey, s.embeddingsModel, batch.map((b) => b.chunk), 60_000)
      for (let j = 0; j < batch.length; j++) {
        const id = batch[j].row.id
        const mine = got.get(id)
        if (mine) mine.push(vectors[j])
        else got.set(id, [vectors[j]])
      }
      for (const { row } of batch) {
        const vecs = got.get(row.id)
        if (vecs === undefined || vecs.length !== entryChunks(row).length) continue
        // The race: the row may have been edited while the network call
        // was in flight — write the vectors only if the row is unchanged,
        // or we would tag the OLD text's vectors with the current model
        // and it would never be re-derived. A changed row stays pending
        // and the rerun below picks it up.
        const written = await db.wiki
          .where('id').equals(row.id)
          .and((r) => r.updatedAt === row.updatedAt)
          .modify({ embedding: { model: s.embeddingsModel, vectors: vecs } })
        // Written (or skipped by the race guard): done with this entry —
        // its other chunks in this batch must not write it again.
        got.delete(row.id)
        // Update the worker index directly instead of syncEntry —
        // the flush must not schedule the next flush itself.
        if (written > 0 && worker) {
          const fresh = await db.wiki.get(row.id)
          if (fresh) worker.postMessage({ type: 'upsert', entry: asDoc(fresh) })
        }
      }
    }
  } catch (err) {
    console.warn('[clea] embedding backlog not flushed:', err instanceof Error ? err.message : err)
  } finally {
    flushing = false
    if (rerun) {
      rerun = false
      void ensurePendingEmbeddings()
    }
  }
}
