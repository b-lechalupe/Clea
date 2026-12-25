// Sync V2— digests, pure.
//   node --test tests/digest.test.ts
// A session compares digests before sending anything: equal root = nothing
// to do; otherwise only the differing buckets list their heads. So:
//   * every entity has a head {id, rev, d}: rev = its version (updatedAt,
//     ts), d = a digest of what the peer must agree on;
//   * an entity goes to bucket bucketOf(id) (64 buckets); a bucket digest
//     covers the sorted (id, rev, d) of its entities — order-independent;
//   * the root digest covers every kind's buckets, kinds in a fixed order;
//   * a conversation's d covers its row AND the SET of its messages
//     (mid|parentMid) — never which branch a device is reading;
//   * a wiki entry's d covers its text, never its vectors;
//   * hashing is pure JS (js-sha256): the phone on http://192.168.x.y is
//     not a secure context, crypto.subtle does not exist there.
import test from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import {
  BUCKET_COUNT,
  KINDS,
  bucketDigests,
  bucketOf,
  conversationHead,
  projectHead,
  revisionHead,
  rootDigest,
  sha,
  tombstoneHead,
  wikiHead,
  type Head,
  type Kind,
} from '../src/lib/sync/digest.ts'
import type { ConversationRow, ProjectRow, WikiRevisionRow, WikiRow } from '../src/lib/db.ts'

const project: ProjectRow = { id: 'p1', name: 'Studio', systemPrompt: 'Be brief.', model: 'm', createdAt: 1, updatedAt: 5 }
const conv: ConversationRow = {
  id: 'c1', projectId: 'p1', title: 'Garden', confidential: false, model: 'm', createdAt: 1, updatedAt: 9,
  lastPromptTokens: 100, lastCompletionTokens: 20,
  checkpoints: { a1: { text: 'summary', atMid: 'a3' } },
}
const msgs = [
  { mid: 'u1', parentMid: null },
  { mid: 'a1', parentMid: 'u1' },
  { mid: 'a1b', parentMid: 'u1' },
]
const entry: WikiRow = {
  id: 'w1', namespace: 'p1', title: 'Note', content: 'Body', tags: ['x', 'y'], summary: 'S', source: 'user',
  embedding: { model: 'bge-m3', vectors: [[0.1, 0.2]] }, createdAt: 1, updatedAt: 7,
}
const shuffle = <T>(a: T[]): T[] => [...a].reverse()

test('sha: SHA-256 hex (pure JS, the known vector)', () => {
  assert.strictEqual(sha('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('the module never uses crypto.subtle (not a secure context on the LAN)', () => {
  const src = readFileSync(new URL('../src/lib/sync/digest.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /crypto\.subtle|subtle\./)
})

test('bucketOf: deterministic, in range, spread over the 64 buckets', () => {
  assert.strictEqual(BUCKET_COUNT, 64)
  assert.strictEqual(bucketOf('abc'), bucketOf('abc'))
  const seen = new Set<number>()
  for (let i = 0; i < 2000; i++) {
    const b = bucketOf(`id-${i}`)
    assert.ok(Number.isInteger(b) && b >= 0 && b < 64)
    seen.add(b)
  }
  assert.ok(seen.size >= 60, `only ${seen.size} buckets used`)
})

test('projectHead: rev = updatedAt (createdAt when never updated); d flips on each synced field', () => {
  const h = projectHead(project)
  assert.deepStrictEqual([h.id, h.rev], ['p1', 5])
  assert.strictEqual(projectHead({ ...project, updatedAt: undefined }).rev, 1)
  for (const change of [{ name: 'Other' }, { systemPrompt: 'Be long.' }, { model: 'n' }]) {
    assert.notStrictEqual(projectHead({ ...project, ...change }).d, h.d, JSON.stringify(change))
  }
  assert.strictEqual(projectHead({ ...project }).d, h.d, 'same content, same d')
})

test('conversationHead: d flips on each mutable field, on a message added, on a parent changed', () => {
  const h = conversationHead(conv, msgs)
  assert.deepStrictEqual([h.id, h.rev], ['c1', 9])
  const changes: Partial<ConversationRow>[] = [
    { title: 'Party' },
    { model: 'n' },
    { lastPromptTokens: 101 },
    { lastCompletionTokens: 21 },
    { checkpoints: { a1: { text: 'summary 2', atMid: 'a3' } } },
    { checkpoints: { a1: { text: 'summary', atMid: 'a4' } } },
    { checkpoints: { a1: { text: 'summary', atMid: 'a3' }, u9: { text: 't', atMid: 'u9' } } },
    { checkpoints: undefined },
  ]
  for (const change of changes) {
    assert.notStrictEqual(conversationHead({ ...conv, ...change }, msgs).d, h.d, JSON.stringify(change))
  }
  assert.notStrictEqual(conversationHead(conv, [...msgs, { mid: 'u2', parentMid: 'a1' }]).d, h.d, 'a message added')
  assert.notStrictEqual(conversationHead(conv, [msgs[0], msgs[1], { mid: 'a1b', parentMid: 'a1' }]).d, h.d, 'a parent changed')
})

test('conversationHead: the message SET counts, not its order; absent and undefined fields are the same', () => {
  const h = conversationHead(conv, msgs)
  assert.strictEqual(conversationHead(conv, shuffle(msgs)).d, h.d)
  const reordered: ConversationRow = { ...conv, checkpoints: { ...conv.checkpoints } }
  assert.strictEqual(conversationHead(reordered, msgs).d, h.d)
  const bare: ConversationRow = { id: 'c2', projectId: 'p1', title: '', confidential: false, model: 'm', createdAt: 1, updatedAt: 1 }
  assert.strictEqual(
    conversationHead({ ...bare, lastPromptTokens: undefined, checkpoints: undefined }, []).d,
    conversationHead(bare, []).d,
  )
})

test('wikiHead: d covers the text (and the namespace), never the vectors', () => {
  const h = wikiHead(entry)
  assert.deepStrictEqual([h.id, h.rev], ['w1', 7])
  for (const change of [{ title: 'T' }, { content: 'C' }, { tags: ['x'] }, { summary: 'S2' }, { namespace: 'root' }] as Partial<WikiRow>[]) {
    assert.notStrictEqual(wikiHead({ ...entry, ...change }).d, h.d, JSON.stringify(change))
  }
  assert.strictEqual(wikiHead({ ...entry, embedding: { model: 'bge-m3', vectors: [[0.3]] } }).d, h.d, 'vectors are not text')
  assert.strictEqual(wikiHead({ ...entry, embedding: undefined }).d, h.d)
})

test('revisionHead and tombstoneHead: rev = ts', () => {
  const r: WikiRevisionRow = { id: 'r1', entryId: 'w1', title: 'Note', content: 'old', ts: 3 }
  assert.deepStrictEqual([revisionHead(r).id, revisionHead(r).rev], ['r1', 3])
  assert.notStrictEqual(revisionHead({ ...r, content: 'older' }).d, revisionHead(r).d)
  const t = tombstoneHead('conv:c9', 42)
  assert.deepStrictEqual([t.id, t.rev], ['conv:c9', 42])
  assert.notStrictEqual(tombstoneHead('conv:c9', 43).d, t.d)
})

const heads = (n: number, salt = ''): Head[] =>
  Array.from({ length: n }, (_, i) => ({ id: `e${i}`, rev: i, d: sha(`${i}${salt}`) }))

test('bucketDigests: 64 digests, order-independent, one change flips exactly its bucket', () => {
  const hs = heads(300)
  const b = bucketDigests(hs)
  assert.strictEqual(b.length, 64)
  assert.deepStrictEqual(bucketDigests(shuffle(hs)), b)
  const changed = hs.map((h) => (h.id === 'e7' ? { ...h, rev: 999 } : h))
  const b2 = bucketDigests(changed)
  const diff = b.map((d, i) => (d === b2[i] ? -1 : i)).filter((i) => i >= 0)
  assert.deepStrictEqual(diff, [bucketOf('e7')])
  const empty = bucketDigests([])
  assert.ok(empty.every((d) => d === empty[0]), 'empty buckets all look alike')
})

test('rootDigest: covers every kind in a fixed order', () => {
  assert.deepStrictEqual(KINDS, ['projects', 'conversations', 'wiki', 'wikiRevs', 'tombstones', 'settings'])
  const none = bucketDigests([])
  const some = bucketDigests(heads(5))
  const all = (over: Partial<Record<Kind, string[]>> = {}) =>
    Object.fromEntries(KINDS.map((k) => [k, over[k] ?? none])) as Record<Kind, string[]>
  const base = rootDigest(all())
  assert.strictEqual(rootDigest(all()), base)
  for (const k of KINDS) assert.notStrictEqual(rootDigest(all({ [k]: some })), base, k)
  assert.notStrictEqual(rootDigest(all({ projects: some })), rootDigest(all({ wiki: some })), 'kinds are not interchangeable')
})
