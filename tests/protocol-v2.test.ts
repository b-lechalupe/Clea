// Sync V2— the session protocol and its codec,
// over the in-memory loopback channel.
//   node --test tests/protocol-v2.test.ts
// runSessionV2(local, channel, self, opts) → { peer, peerInfo, stats }:
//   * both sides run it at once; `local` is this device's FULL SyncState;
//   * `peer` is what the other side sent — only the entities in play (the
//     digests differ) — ready for applyV2(peer). Nothing is written here:
//     the caller applies after the session resolved (gated on `done`);
//   * hello `{type:'hello', v: 2, deviceId, proof?, root…}` travels plain;
//     the frames after it go through the codec as `{type:'frame', z}`
//     (gzip + base64 in the app, JSON text in identityCodec). The WebRTC
//     adapter already chunks big messages (webrtc.ts), so no length prefix;
//   * stats.bytesOut / bytesIn = characters of the JSON of every message
//     sent / received on the channel, hello included; stats.items = rows
//     received;
//   * fast path: equal roots → both sides send done, a few hundred bytes;
//   * one new message in a 40-conversation workspace costs a few KB;
//   * caps (bytes, items): exceeded → the session rejects;
//   * nothing leaves before the peer's hello passed verifyProof; a V1 peer
//     (no `v: 2`) is refused with a clear reason.
import test from 'node:test'
import assert from 'node:assert'
// The loopback pair and the channel type live in protocol-v2.ts (V1's
// protocol.ts goes in and is not importable under node: it imports
// './merge' without an extension).
import { createLoopbackPair, gzipCodec, identityCodec, runSessionV2, type SyncChannel } from '../src/lib/sync/protocol-v2.ts'
import { merge, type Changeset, type SyncState } from '../src/lib/sync/merge-v2.ts'
import type { ConversationRow, MessageRow, ProjectRow, WikiRevisionRow, WikiRow } from '../src/lib/db.ts'

const now = 1_000_000
const proj = (id: string, updatedAt: number, name = id): ProjectRow => ({ id, name, systemPrompt: '', model: 'm', createdAt: 1, updatedAt })
const conv = (id: string, updatedAt: number, extra: Partial<ConversationRow> = {}): ConversationRow =>
  ({ id, projectId: 'root', title: `title ${id}`, confidential: false, model: 'm', createdAt: 1, updatedAt, ...extra })
const msg = (conversationId: string, mid: string, parentMid: string | null, createdAt: number): MessageRow =>
  ({ conversationId, mid, parentMid, role: 'user', content: `A message ${mid} with some ordinary words in it.`, createdAt })
const wiki = (id: string, updatedAt: number, extra: Partial<WikiRow> = {}): WikiRow =>
  ({ id, namespace: 'root', title: id, content: `note ${id}`, tags: [], source: 'user', createdAt: 1, updatedAt, ...extra })
const rev = (id: string, entryId: string, ts: number): WikiRevisionRow => ({ id, entryId, title: 't', content: id, ts })
const empty = (): SyncState => ({ projects: [proj('root', 1)], conversations: [], messages: [], wiki: [], wikiRevisions: [], tombstones: {} })

/** A workspace: 40 conversations of 30 messages, 20 wiki entries. */
function workspace(): SyncState {
  const s = empty()
  s.projects.push(proj('p1', 2, 'Studio'))
  for (let c = 0; c < 40; c++) {
    const id = `conv-${c}`
    s.conversations.push(conv(id, 10 + c, { projectId: c % 2 ? 'p1' : 'root' }))
    let parent: string | null = null
    for (let i = 0; i < 30; i++) {
      const mid = `${id}-m${i}`
      s.messages.push(msg(id, mid, parent, i + 1))
      parent = mid
    }
  }
  for (let w = 0; w < 20; w++) s.wiki.push(wiki(`w${w}`, 5 + w))
  return s
}

/** What a device holds after applying a changeset (as in merge-v2.test). */
function applied(s: SyncState, c: Changeset): SyncState {
  const up = <T>(rows: T[], ups: T[], del: string[], key: (r: T) => string) => {
    const m = new Map(rows.map((r) => [key(r), r]))
    for (const k of del) m.delete(k)
    for (const r of ups) m.set(key(r), r)
    return [...m.values()].sort((a, b) => (key(a) < key(b) ? -1 : 1))
  }
  const strip = (r: MessageRow) => { const { seq: _s, ...rest } = r; return rest as MessageRow }
  return {
    projects: up(s.projects, c.projects, c.deletes.projects, (r) => r.id),
    conversations: up(s.conversations, c.conversations, c.deletes.conversations, (r) => r.id),
    messages: up(s.messages, c.messages, c.deletes.messages, (r) => `${r.conversationId}|${r.mid}`).map(strip),
    wiki: up(s.wiki, c.wiki, c.deletes.wiki, (r) => r.id),
    wikiRevisions: up(s.wikiRevisions, c.wikiRevisions, c.deletes.wikiRevisions, (r) => r.id),
    tombstones: Object.fromEntries(Object.entries({ ...s.tombstones, ...c.tombstones }).sort()),
  }
}

async function session(a: SyncState, b: SyncState, codec = identityCodec) {
  const [ca, cb] = createLoopbackPair()
  const [ra, rb] = await Promise.all([
    runSessionV2(a, ca, { deviceId: 'A' }, { codec }),
    runSessionV2(b, cb, { deviceId: 'B' }, { codec }),
  ])
  return { ra, rb }
}
/** A full sync between two devices: both apply what they received. */
async function sync(a: SyncState, b: SyncState, codec = identityCodec) {
  const { ra, rb } = await session(a, b, codec)
  const onA = applied(a, merge(a, ra.peer, { now }).changeset)
  const onB = applied(b, merge(b, rb.peer, { now }).changeset)
  return { onA, onB, ra, rb }
}

test('gzipCodec round-trips, and shrinks a repetitive frame', async () => {
  const obj = { rows: Array.from({ length: 200 }, (_, i) => ({ id: `id-${i}`, text: 'the same words again and again' })) }
  const z = await gzipCodec.encode(obj)
  assert.strictEqual(typeof z, 'string')
  assert.deepStrictEqual(await gzipCodec.decode(z), obj)
  assert.ok(z.length < JSON.stringify(obj).length / 4, `gzip+base64 ${z.length} vs JSON ${JSON.stringify(obj).length}`)
})

test('a fresh device receives the whole workspace; both devices end up identical', async () => {
  const a = workspace()
  const { onA, onB, rb } = await sync(a, empty())
  assert.strictEqual(rb.peer.messages.length, 1200)
  assert.deepStrictEqual(onB, onA)
  assert.deepStrictEqual(onA, applied(a, merge(a, empty(), { now }).changeset), 'A gained nothing')
})

test('fast path: equal workspaces exchange a few hundred bytes and nothing to apply', async () => {
  const a = workspace()
  const { ra, rb } = await session(a, structuredClone(a), gzipCodec)
  for (const r of [ra, rb]) {
    assert.ok(r.stats.bytesOut < 1024, `bytesOut ${r.stats.bytesOut}`)
    assert.deepStrictEqual([r.peer.conversations.length, r.peer.messages.length, r.peer.wiki.length, Object.keys(r.peer.tombstones).length], [0, 0, 0, 0])
  }
})

test('one new message in a 40-conversation workspace costs a few KB, and only that message travels', async () => {
  const a = workspace()
  const b = structuredClone(a)
  b.conversations[7] = { ...b.conversations[7], updatedAt: 500 }
  b.messages.push(msg('conv-7', 'conv-7-new', 'conv-7-m29', 500))
  const { onA, onB, ra, rb } = await sync(a, b, gzipCodec)
  assert.deepStrictEqual(ra.peer.messages.map((m) => m.mid), ['conv-7-new'], 'only the missing message')
  assert.deepStrictEqual(ra.peer.conversations.map((c) => c.id), ['conv-7'])
  assert.deepStrictEqual(rb.peer.messages, [], 'B lacks nothing')
  assert.ok(ra.stats.bytesOut < 8 * 1024 && rb.stats.bytesOut < 8 * 1024, `bytes ${ra.stats.bytesOut} / ${rb.stats.bytesOut}`)
  assert.deepStrictEqual(onA, onB)
})

test('two diverged devices converge: branches, renames, deletes, wiki and revisions', async () => {
  const a = workspace()
  const b = structuredClone(a)
  // A edits a question of conv-1 (a sibling branch) and renames p1.
  a.messages.push(msg('conv-1', 'a-edit', 'conv-1-m10', 300))
  a.conversations[1] = { ...a.conversations[1], updatedAt: 300 }
  a.projects[1] = { ...a.projects[1], name: 'Studio (A)', updatedAt: 300 }
  // B continues conv-1, deletes conv-2, edits a note with revisions, deletes another.
  b.messages.push(msg('conv-1', 'b-next', 'conv-1-m29', 310))
  b.conversations[1] = { ...b.conversations[1], updatedAt: 310 }
  b.conversations = b.conversations.filter((c) => c.id !== 'conv-2')
  b.messages = b.messages.filter((m) => m.conversationId !== 'conv-2')
  b.tombstones['conv:conv-2'] = 320
  b.wiki[3] = { ...b.wiki[3], content: 'edited on B', updatedAt: 330 }
  b.wikiRevisions.push(rev('r1', 'w3', 329))
  b.wiki = b.wiki.filter((w) => w.id !== 'w4')
  b.tombstones['wiki:w4'] = 340
  const { onA, onB } = await sync(a, b, gzipCodec)
  assert.deepStrictEqual(onA, onB)
  assert.ok(onA.messages.some((m) => m.mid === 'a-edit') && onA.messages.some((m) => m.mid === 'b-next'), 'both branches')
  assert.ok(!onA.conversations.some((c) => c.id === 'conv-2'))
  assert.strictEqual(onA.wiki.find((w) => w.id === 'w3')?.content, 'edited on B')
  assert.ok(!onA.wiki.some((w) => w.id === 'w4'))
  assert.strictEqual(onA.projects.find((p) => p.id === 'p1')?.name, 'Studio (A)')
  assert.deepStrictEqual(onA.wikiRevisions.map((r) => r.id), ['r1'])
  // And a second session finds nothing to do.
  const again = await session(onA, onB, gzipCodec)
  assert.ok(again.ra.stats.bytesOut < 1024)
})

test('the session resolves only after the peer\'s done; a channel that dies before rejects', async () => {
  const [ca, cb] = createLoopbackPair()
  // B's side: forward everything to A except its last message (done), then fail.
  let fail: ((e: Error) => void) | null = null
  const sent: unknown[] = []
  const cutB: SyncChannel = {
    send(m) { sent.push(m); if ((m as { type: string }).type !== 'done') cb.send(m) },
    onMessage: (h) => cb.onMessage(h),
    close: () => cb.close(),
  }
  const caWithError: SyncChannel = { ...ca, send: (m) => ca.send(m), onMessage: (h) => ca.onMessage(h), onError: (h) => { fail = h }, close: () => ca.close() }
  const pa = runSessionV2(workspace(), caWithError, { deviceId: 'A' }, { codec: identityCodec })
  const pb = runSessionV2(empty(), cutB, { deviceId: 'B' }, { codec: identityCodec })
  await pb
  let resolved = false
  void pa.then(() => { resolved = true }, () => {})
  await new Promise((r) => setTimeout(r, 50))
  assert.strictEqual(resolved, false, 'no done from B: A is still waiting')
  fail!(new Error('sync channel closed'))
  await assert.rejects(pa, /closed/)
})

test('nothing but the hello leaves before the peer\'s proof is verified; a failed proof rejects', async () => {
  const [ca, cb] = createLoopbackPair()
  const fromA: string[] = []
  const spyA: SyncChannel = { send: (m) => { fromA.push((m as { type: string }).type); ca.send(m) }, onMessage: (h) => ca.onMessage(h), close: () => ca.close() }
  const pa = runSessionV2(workspace(), spyA, { deviceId: 'A' }, { codec: identityCodec, verifyProof: async () => false })
  const pb = runSessionV2(empty(), cb, { deviceId: 'B' }, { codec: identityCodec })
  await assert.rejects(pa, /not paired/)
  void pb.catch(() => {})
  await new Promise((r) => setTimeout(r, 20))
  assert.deepStrictEqual(fromA, ['hello'])
})

test('a peer claiming this same device is refused', async () => {
  const [ca, cb] = createLoopbackPair()
  const pa = runSessionV2(empty(), ca, { deviceId: 'X' }, { codec: identityCodec })
  const pb = runSessionV2(empty(), cb, { deviceId: 'X' }, { codec: identityCodec })
  await assert.rejects(pa, /same device/)
  await assert.rejects(pb, /same device/)
})

test('a V1 peer is refused with a clear reason', async () => {
  const [ca, cb] = createLoopbackPair()
  const pa = runSessionV2(empty(), ca, { deviceId: 'A' }, { codec: identityCodec })
  cb.onMessage(() => {})
  cb.send({ type: 'hello', deviceId: 'B' })
  await assert.rejects(pa, /version|update/i)
})

test('caps: a peer sending more items than allowed is refused', async () => {
  const [ca, cb] = createLoopbackPair()
  const pa = runSessionV2(empty(), ca, { deviceId: 'A' }, { codec: identityCodec, caps: { bytes: 32 * 1024 * 1024, items: 100 } })
  const pb = runSessionV2(workspace(), cb, { deviceId: 'B' }, { codec: identityCodec })
  void pb.catch(() => {})
  await assert.rejects(pa, /cap|too (large|many)/i)
})

test('a malformed frame rejects the session', async () => {
  const [ca, cb] = createLoopbackPair()
  const pa = runSessionV2(empty(), ca, { deviceId: 'A' }, { codec: gzipCodec })
  cb.onMessage(() => {})
  cb.send({ type: 'hello', v: 2, deviceId: 'B', root: 'x' } as never)
  cb.send({ type: 'frame', z: 'this is not gzip' } as never)
  await assert.rejects(pa)
})

// ---- vectors travel as Float32 ---------------------------------------------
test('wiki vectors travel as Float32: same numbers at float precision, a fraction of the JSON size', async () => {
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5
  const vectors = Array.from({ length: 3 }, () => Array.from({ length: 1024 }, rnd))
  const b = empty()
  b.wiki = [wiki('w1', 5, { embedding: { model: 'bge-m3', vectors } })]
  const { ra, rb } = await session(empty(), b, gzipCodec)
  const got = ra.peer.wiki[0]?.embedding
  assert.strictEqual(got?.model, 'bge-m3')
  assert.ok(Array.isArray(got?.vectors[0]), 'plain number arrays for the search engine')
  assert.deepStrictEqual(got!.vectors, vectors.map((v) => v.map(Math.fround)))
  const json = JSON.stringify(vectors).length
  assert.ok(rb.stats.bytesOut < json * 0.45, `sent ${rb.stats.bytesOut} for ${json} chars of JSON vectors`)
})
