// The PURE part of the RAG search engine.
//
// Hybrid scoring = lexical (keyword) + vector (cosine similarity), each
// signal scaled to 0..1 across the candidate set, then combined 50/50.
// when the query has no embedding (or no embeddings model configured)
// the lexical score IS the whole result.
//
// No DOM, no fetch, no IndexedDB on purpose: the Web Worker (worker.ts)
// is a thin shell around this file, and the unit tests run it directly
// in Node.

export interface RagDoc {
  id: string
  namespace: string
  title: string
  content: string
  tags: string[]
  /** One vector per chunk of the entry (chunk.ts entryChunks, same
   *  order); the doc's vector score is its BEST chunk's cosine. */
  embeddings?: number[][]
  /** Which model produced `embeddings` — a vector from another
   *  model is meaningless to compare, even at the same dimension. */
  embeddingModel?: string
}

export interface RagHit {
  id: string
  title: string
  snippet: string
  namespace: string
  score: number
}

/** Tiny fr+en stopword set: just the words that would drown a search. */
const STOP = new Set([
  'le', 'la', 'les', 'de', 'des', 'du', 'et', 'à', 'a', 'en', 'un', 'une',
  'au', 'aux', 'ce', 'cette', 'pour', 'sur', 'par', 'avec', 'dans', 'est',
  'sont', 'être', 'the', 'of', 'and', 'to', 'in', 'is', 'are', 'for',
  'with', 'on', 'that', 'this', 'be',
])

/** Lowercase, NFC-normalize, split on non-letters/digits (apostrophes
 *  count as separators, so "l'homme" matches "homme"), drop single
 *  letters and stopwords. */
export function tokenize(text: string): string[] {
  // NB: a NEGATED Unicode property class ([^p{L}]) is not valid JS — it
  // would parse as a literal character set. Match the positive class.
  return (text.toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? []).filter((tok) =>
    tok.length > 1 && !STOP.has(tok),
  )
}

/** Cosine similarity. Length mismatch (a model change mid-flight) falls
 *  back to the common prefix; zero vectors score 0. hybridSearch guards
 *  mismatches and never calls this across them. */
export function cosine(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length)
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (!na || !nb) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

function frequencies(tokens: string[]): Map<string, number> {
  const m = new Map<string, number>()
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1)
  return m
}

/** Per-doc lexical score: weighted term counts (title ×3, tags ×2,
 *  content ×1), damped by document length so one long note cannot
 *  outrank a precise one. Docs with no query term score 0. */
export function lexicalScores(query: string, docs: RagDoc[]): Map<string, number> {
  const qTerms = [...new Set(tokenize(query))]
  const out = new Map<string, number>()
  for (const d of docs) {
    const content = tokenize(d.content)
    const contentF = frequencies(content)
    const titleF = frequencies(tokenize(d.title))
    const tagsF = frequencies(d.tags.flatMap(tokenize))
    let raw = 0
    for (const t of qTerms) {
      raw += (contentF.get(t) ?? 0) + 2 * (tagsF.get(t) ?? 0) + 3 * (titleF.get(t) ?? 0)
    }
    out.set(d.id, raw / (1 + Math.log(1 + content.length)))
  }
  return out
}

/** Markdown stripped to a plain one-liner for result lists. */
export function makeSnippet(content: string, max = 140): string {
  const plain = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`|[\]()~-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? plain.slice(0, max - 1).trimEnd() + '…' : plain
}

/** the hybrid search. `queryEmbedding` null = lexical only.
 *  Docs that score 0 on BOTH signals are dropped; the rest are ranked
 *  by 0.5·lexical + 0.5·cosine (each max-normalized) and truncated to k.
 *  A doc carries one vector per chunk; its cosine is the MAX over
 *  its chunks (no sum, no bonus for several matching chunks — max keeps
 *  a long entry from shadowing other relevant ones) — still ONE result
 *  per entry. `queryModel` = the model that embedded the query: a chunk
 *  vector from another model (or of another length) is skipped — a doc
 *  whose vectors all get skipped gets NO vector score until the backlog
 *  re-embeds it — comparing across models yields
 *  meaningless, often confident, similarities. */
export function hybridSearch(
  query: string,
  docs: RagDoc[],
  queryEmbedding: number[] | null,
  k: number,
  queryModel?: string,
): RagHit[] {
  const lex = lexicalScores(query, docs)
  const cos = new Map<string, number>()
  if (queryEmbedding) {
    for (const d of docs) {
      if (queryModel !== undefined && d.embeddingModel !== queryModel) continue
      let best = 0
      for (const v of d.embeddings ?? []) {
        // Only a vector of the query's own length is comparable.
        if (v.length !== queryEmbedding.length) continue
        const c = Math.max(0, cosine(queryEmbedding, v))
        if (c > best) best = c
      }
      if (best > 0) cos.set(d.id, best)
    }
  }
  const scale = (m: Map<string, number>): ((id: string) => number) => {
    let max = 0
    for (const v of m.values()) if (v > max) max = v
    return max ? (id) => (m.get(id) ?? 0) / max : () => 0
  }
  const sLex = scale(lex)
  const sCos = scale(cos)

  const hits: RagHit[] = []
  for (const d of docs) {
    const score = 0.5 * sLex(d.id) + 0.5 * sCos(d.id)
    if (score > 0) {
      hits.push({ id: d.id, title: d.title, snippet: makeSnippet(d.content), namespace: d.namespace, score })
    }
  }
  hits.sort((a, b) => b.score - a.score)
  return hits.slice(0, k)
}
