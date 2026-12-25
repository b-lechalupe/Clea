// The pure splitter for wiki entries. Small embedding
// models have short windows (EmbeddingGemma: 2k tokens), and
// an entry used to be embedded as ONE text cut at 8 000 characters — a
// long page drowned its details. Chunk to
// CHUNK_CHARS (2 000 chars ≈ 500–650 tokens: well inside a 2k window) with
// CHUNK_OVERLAP (200), so a sentence cut at a boundary is still whole in
// one of the chunks. Each chunk gets its own vector, and an entry is
// scored by its best chunk.
export const CHUNK_CHARS = 2000
export const CHUNK_OVERLAP = 200

/** Sentence ends: cut after the mark; the mark stays in the piece. */
const MARKS: string[] = ['. ', '! ', '? ', '\n']

type Piece = { text: string; join: string }

/** Split a paragraph longer than `cap` into pieces of at most `cap`, at
 *  sentence ends, hard-cutting whatever still overflows. Each piece keeps
 *  its end mark, so pieces glue back with nothing: `piece.join` is ''
 *  except for the first piece of a paragraph, which carries the
 *  paragraph separator. */
function splitLong(p: string, cap: number, firstJoin: string): Piece[] {
  const out: Piece[] = []
  let rest = p
  let first = true
  while (rest.length > cap) {
    let cut = -1
    for (const mark of MARKS) {
      // The mark must END within the cap (the piece keeps it).
      const idx = rest.lastIndexOf(mark, cap - mark.length)
      if (idx >= 0 && idx + mark.length > cut) cut = idx + mark.length
    }
    const end = cut > 0 ? cut : cap
    out.push({ text: rest.slice(0, end), join: first ? firstJoin : '' })
    rest = rest.slice(end)
    first = false
  }
  out.push({ text: rest, join: first ? firstJoin : '' })
  return out
}

export function chunkText(text: string, max = CHUNK_CHARS, overlap = CHUNK_OVERLAP): string[] {
  if (text.length <= max) return [text]
  // A chunk after the first starts with up to `overlap` characters of the
  // previous one plus at most 2 characters of joiner, and must still fit
  // in `max` — so no piece may exceed this (room kept for the overlap).
  const cap = max - overlap - 2
  const pieces: Piece[] = []
  text.split('\n\n').forEach((p, i) => {
    const join = i === 0 ? '' : '\n\n'
    if (p.length <= cap) pieces.push({ text: p, join })
    else pieces.push(...splitLong(p, cap, join))
  })
  const chunks: string[] = []
  let cur = ''
  let started = false
  for (const piece of pieces) {
    if (!started) {
      cur = piece.text
      started = true
      continue
    }
    if (cur.length + piece.join.length + piece.text.length <= max) {
      cur += piece.join + piece.text
      continue
    }
    chunks.push(cur)
    cur = cur.slice(-Math.min(overlap, cur.length)) + piece.join + piece.text
  }
  if (started) chunks.push(cur)
  return chunks
}

/** The entry's chunks: the title leads every chunk; the summary rides
 *  the first one only. */
export function entryChunks(e: { title: string; summary?: string; content: string }): string[] {
  const chunks = chunkText(e.content)
  const lead = `${e.title}\n`
  const head = e.summary ? `${lead}${e.summary}\n` : lead
  return chunks.map((c, i) => (i === 0 ? head + c : lead + c))
}
