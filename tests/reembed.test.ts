// Re-embedding: ensurePendingEmbeddings rewrites the vectors after a
// model change, and after an entry update that invalidates its vector.
//   node --test tests/reembed.test.ts
// Same rig as wiki.test.ts (fake-indexeddb + real Dexie), plus a live stub
// endpoint (deterministic 3-d vectors) and an active pinia for the
// settings store.
import 'fake-indexeddb/auto'
import { test, after } from 'node:test'
import assert from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'

import { db } from '../src/lib/db.ts'
import { createWikiEntry, updateWikiEntry } from '../src/lib/wiki.ts'
import { ensurePendingEmbeddings, syncEntry } from '../src/lib/rag/rag.ts'
import { entryChunks } from '../src/lib/rag/chunk.ts'
import { useSettingsStore } from '../src/stores/settings.ts'

const STUB = fileURLToPath(new URL('./stub-server.mjs', import.meta.url))
const PORT = 8811
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function startStub(port: number): Promise<ChildProcess> {
  const p = spawn(process.execPath, [STUB], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' })
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) return p
    } catch {
      /* not up yet */
    }
    await sleep(100)
  }
  throw new Error(`stub on port ${port} never came up`)
}

setActivePinia(createPinia())
const stub = await startStub(PORT)
// The spawned child keeps the event loop alive until it exits.
after(() => stub.kill())

const settings = useSettingsStore()
await settings.update({ endpointUrl: `http://127.0.0.1:${PORT}`, embeddingsModel: 'model-a' })

test('flush: every vector-less entry gets embedded', async () => {
  const a = await createWikiEntry('root', { title: 'Alpha', content: 'first note', source: 'user' })
  const b = await createWikiEntry('root', { title: 'Beta', content: 'second note', source: 'user' })
  assert.strictEqual((await db.wiki.get(a.id)).embedding, undefined)

  await ensurePendingEmbeddings()

  for (const id of [a.id, b.id]) {
    const e = await db.wiki.get(id)
    assert.strictEqual(e.embedding?.model, 'model-a')
    assert.strictEqual(e.embedding?.vectors.length, 1, 'a short entry is one chunk')
    assert.ok((e.embedding?.vectors[0].length ?? 0) > 0)
  }
})

test('flush: a model change re-embeds everything', async () => {
  await settings.update({ embeddingsModel: 'model-b' })
  await ensurePendingEmbeddings()
  const rows = await db.wiki.toArray()
  assert.ok(rows.length >= 2)
  for (const r of rows) assert.strictEqual(r.embedding?.model, 'model-b')
})

test('update: a content change drops the vector, flush re-embeds it', async () => {
  const e = await createWikiEntry('root', { title: 'Gamma', content: 'v1 content', source: 'user' })
  await ensurePendingEmbeddings()
  assert.ok((await db.wiki.get(e.id)).embedding)

  await updateWikiEntry(e.id, ['root'], { content: 'v2 content', source: 'user' })
  assert.strictEqual((await db.wiki.get(e.id)).embedding, undefined)

  await ensurePendingEmbeddings()
  assert.strictEqual((await db.wiki.get(e.id)).embedding?.model, 'model-b')
})

test('update: a tags-only patch keeps its vector', async () => {
  const e = await createWikiEntry('root', { title: 'Delta', content: 'stable content', source: 'user' })
  await ensurePendingEmbeddings()
  const before = (await db.wiki.get(e.id)).embedding

  await updateWikiEntry(e.id, ['root'], { tags: ['new'], source: 'user' })
  const after = (await db.wiki.get(e.id)).embedding
  assert.ok(before?.vectors?.length, 'the entry had its vectors')
  assert.deepStrictEqual(after?.vectors, before?.vectors)
})

/** The stub's deterministic vector ([word count, char count, char-code
 *  sum]) — the same formula tests/stub-server.mjs answers with. */
function stubVec(text: string): number[] {
  const s = String(text)
  const words = s.toLowerCase().split(/\s+/).filter(Boolean)
  const sum = [...s].reduce((a, c) => a + (c.codePointAt(0) ?? 0), 0)
  return [words.length, s.length, sum]
}

/** The debounced flush is ~500 ms + a network round — poll rather
 *  than sleep a fixed time. */
async function waitForVector(id: string): Promise<{ model?: string; vector?: number[] } | undefined> {
  for (let i = 0; i < 40; i++) {
    const e = await db.wiki.get(id)
    if (e?.embedding) return e.embedding
    await sleep(100)
  }
  return undefined
}

test('B-5 trigger: a created/updated entry gets its vector THIS session, without a direct flush call', async () => {
  // Same path the UI and the tools take after a local create/update.
  const e = await createWikiEntry('root', { title: 'Epsilon', content: 'session vector v1', source: 'user' })
  await syncEntry(e.id)
  const vec1 = await waitForVector(e.id)
  assert.ok(vec1, 'created entry got no vector within 4 s')
  // The row's text at this point IS 'session vector v1' — the vector must
  // be the stub's deterministic vector of exactly that text.
  assert.deepStrictEqual(vec1!.vectors, entryChunks((await db.wiki.get(e.id))!).map(stubVec))

  // An edit drops the vector; syncEntry must bring it back, not the next boot.
  await updateWikiEntry(e.id, ['root'], { content: 'session vector v2', source: 'user' })
  assert.strictEqual((await db.wiki.get(e.id)).embedding, undefined)
  await syncEntry(e.id)
  const vec2 = await waitForVector(e.id)
  assert.deepStrictEqual(vec2!.vectors, entryChunks((await db.wiki.get(e.id))!).map(stubVec))
})

test('B-5 race: an entry edited mid-flush never ends up with the OLD text\'s vector', async () => {
  const e = await createWikiEntry('root', { title: 'Zeta', content: 'race old text', source: 'user' })
  // Start a flush (its snapshot and network call are in flight), then edit
  // the row while it is. Either the snapshot already saw the new text (the
  // write is consistent) or it saw the old one — then the guarded write
  // must skip and the rerun must re-embed the new text.
  const flush = ensurePendingEmbeddings()
  // The production edit path (UI and tools both call syncEntry after an
  // update) — that is what schedules the re-embed if the guarded write
  // below has to skip.
  await updateWikiEntry(e.id, ['root'], { content: 'race new text', source: 'user' })
  void syncEntry(e.id)
  await flush
  const vec = await waitForVector(e.id)
  assert.ok(vec, 'entry never became embedded')
  // The vector must come from the NEW text — never the old one the flush
  // may have snapshotted.
  const row = (await db.wiki.get(e.id))!
  assert.strictEqual(row.content, 'race new text')
  assert.deepStrictEqual(vec!.vectors, entryChunks(row).map(stubVec))
})

// The flush wrote each vector through syncEntry, and syncEntry
// schedules a flush — so every productive flush was followed, 500 ms
// later, by one more full scan of the wiki that found nothing to do. The
// flush itself must not schedule another one.
test('A productive flush does not schedule another pass', async () => {
  await createWikiEntry('root', { title: 'Delta', content: 'needs a vector', source: 'user' })
  await ensurePendingEmbeddings()
  // Count the full scans that happen after the flush ended.
  const original = db.wiki.toArray.bind(db.wiki)
  let scans = 0
  db.wiki.toArray = (async (...args: unknown[]) => { scans++; return original(...(args as [])) }) as typeof db.wiki.toArray
  try {
    await sleep(900) // past the 500 ms flush debounce
  } finally {
    db.wiki.toArray = original
  }
  assert.strictEqual(scans, 0, `the flush scheduled ${scans} more scan(s)`)
})

// One vector per chunk, the whole entry embedded — no more cut
// at 8 000 characters; an old single-vector row is pending (re-embedded
// in the new shape, no migration).
test('A long entry gets one vector per chunk, its end included', async () => {
  const tail = 'The very last sentence of the page is about copper.'
  const content = Array.from({ length: 20 }, (_, i) => `Paragraph ${i} ` + 'text '.repeat(100)).join('\n\n') + '\n\n' + tail
  assert.ok(content.length > 8000)
  const e = await createWikiEntry('root', { title: 'Long page', content, source: 'user' })
  await ensurePendingEmbeddings()
  const row = (await db.wiki.get(e.id))!
  const chunks = entryChunks(row)
  assert.ok(chunks.length > 4)
  assert.ok(chunks.at(-1)!.includes(tail), 'the end of the page is in a chunk')
  assert.deepStrictEqual(row.embedding?.vectors, chunks.map(stubVec))
})

test('An old single-vector row is pending and comes back with one vector per chunk', async () => {
  const e = await createWikiEntry('root', { title: 'Old row', content: 'stored before CK2', source: 'user' })
  const model = settings.settings.embeddingsModel
  await db.wiki.update(e.id, { embedding: { model, vector: [1, 2, 3] } as never })
  await ensurePendingEmbeddings()
  const row = (await db.wiki.get(e.id))!
  assert.deepStrictEqual(row.embedding, { model, vectors: entryChunks(row).map(stubVec) })
})
