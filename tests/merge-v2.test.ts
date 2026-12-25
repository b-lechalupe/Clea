// Sync V2— the merge, pure.
//   node --test tests/merge-v2.test.ts
// merge(local, peer, opts) → { changeset, report }:
//   * `local` = this device's rows of the entities in play, `peer` = what
//     the peer sent; TOMBSTONES are the full sets on both sides;
//   * `changeset` = what THIS device must write to hold the merged state:
//     upserts, deletes, new tombstones — never a snapshot. Rows the device
//     already holds unchanged are not in it;
//   * both devices must end up with the SAME data whatever the order
//     (merge(A,B) applied to A == merge(B,A) applied to B), ties included:
//     an equal `updatedAt` with different content picks the same winner on
//     both sides (otherwise their digests would differ forever).
// Rules: LWW on updatedAt for mutable rows; identity fields pinned (id,
// projectId, createdAt, confidential never come from the peer); checkpoints
// united by anchor; messages united by (conversationId, mid), immutable;
// a tombstone newer than the row wins; `root` is never deleted; orphans of
// a deleted project are dropped and tombstoned (at the project tombstone's
// ts, so both devices write the same tombstone); wiki revisions united, then
// the 10 newest per entry by (ts, id); tombstones united at max ts.
// Message keys in `deletes.messages` are `${conversationId}|${mid}`.
import test from 'node:test'
import assert from 'node:assert'
import { merge, type Changeset, type SyncState } from '../src/lib/sync/merge-v2.ts'
import type { ConversationRow, MessageRow, ProjectRow, WikiRevisionRow, WikiRow } from '../src/lib/db.ts'

const empty = (): SyncState => ({
  projects: [], conversations: [], messages: [], wiki: [], wikiRevisions: [], tombstones: {},
})
const opts = { now: 1_000_000 }

const proj = (id: string, updatedAt: number, name = id): ProjectRow =>
  ({ id, name, systemPrompt: '', model: 'm', createdAt: 1, updatedAt })
const conv = (id: string, updatedAt: number, extra: Partial<ConversationRow> = {}): ConversationRow =>
  ({ id, projectId: 'root', title: 't', confidential: false, model: 'm', createdAt: 1, updatedAt, ...extra })
const msg = (conversationId: string, mid: string, parentMid: string | null, createdAt: number, extra: Partial<MessageRow> = {}): MessageRow =>
  ({ conversationId, mid, parentMid, role: 'user', content: mid, createdAt, ...extra })
const wiki = (id: string, updatedAt: number, extra: Partial<WikiRow> = {}): WikiRow =>
  ({ id, namespace: 'root', title: id, content: 'c', tags: [], source: 'user', createdAt: 1, updatedAt, ...extra })
const rev = (id: string, entryId: string, ts: number): WikiRevisionRow => ({ id, entryId, title: 't', content: id, ts })

/** What a device holds after applying its changeset (the apply, simplified). */
function applied(s: SyncState, c: Changeset): SyncState {
  const up = <T>(rows: T[], ups: T[], del: string[], key: (r: T) => string) => {
    const m = new Map(rows.map((r) => [key(r), r]))
    for (const k of del) m.delete(k)
    for (const r of ups) m.set(key(r), r)
    return [...m.values()].sort((a, b) => (key(a) < key(b) ? -1 : 1))
  }
  const mk = (r: MessageRow) => `${r.conversationId}|${r.mid}`
  const strip = (r: MessageRow) => { const { seq: _s, ...rest } = r; return rest as MessageRow }
  return {
    projects: up(s.projects, c.projects, c.deletes.projects, (r) => r.id),
    conversations: up(s.conversations, c.conversations, c.deletes.conversations, (r) => r.id),
    messages: up(s.messages, c.messages, c.deletes.messages, mk).map(strip),
    wiki: up(s.wiki, c.wiki, c.deletes.wiki, (r) => r.id),
    wikiRevisions: up(s.wikiRevisions, c.wikiRevisions, c.deletes.wikiRevisions, (r) => r.id),
    tombstones: { ...s.tombstones, ...c.tombstones },
  }
}
/** Both directions: the two devices must hold the same thing afterwards. */
function converge(a: SyncState, b: SyncState): SyncState {
  const onA = applied(a, merge(a, b, opts).changeset)
  const onB = applied(b, merge(b, a, opts).changeset)
  assert.deepStrictEqual(onA, onB, 'both devices hold the same data')
  return onA
}
const mids = (s: SyncState, convId: string) => s.messages.filter((m) => m.conversationId === convId).map((m) => m.mid).sort()

test('merging a state with itself writes nothing', () => {
  const a = empty()
  a.projects = [proj('root', 1)]
  a.conversations = [conv('c1', 5)]
  a.messages = [msg('c1', 'u1', null, 1), msg('c1', 'a1', 'u1', 2)]
  a.wiki = [wiki('w1', 3)]
  a.tombstones = { 'conv:c9': 4 }
  const { changeset } = merge(a, structuredClone(a), opts)
  for (const k of ['projects', 'conversations', 'messages', 'wiki', 'wikiRevisions'] as const) {
    assert.deepStrictEqual(changeset[k], [], k)
    assert.deepStrictEqual(changeset.deletes[k], [], `deletes.${k}`)
  }
  assert.deepStrictEqual(changeset.tombstones, {})
})

test('SY1 closed: an edit on one device and a continuation on the other are two branches of ONE conversation', () => {
  // Shared: u1 a1 u2 a2. A edited u2 (sibling u2b + a2b); B continued (u3 a3).
  const shared = [msg('c1', 'u1', null, 1), msg('c1', 'a1', 'u1', 2), msg('c1', 'u2', 'a1', 3), msg('c1', 'a2', 'u2', 4)]
  const a = empty(); a.conversations = [conv('c1', 6)]
  a.messages = [...shared, msg('c1', 'u2b', 'a1', 5), msg('c1', 'a2b', 'u2b', 6)]
  const b = empty(); b.conversations = [conv('c1', 8)]
  b.messages = [...shared, msg('c1', 'u3', 'a2', 7), msg('c1', 'a3', 'u3', 8)]
  const s = converge(a, b)
  assert.strictEqual(s.conversations.length, 1, 'no fork conversation')
  assert.deepStrictEqual(mids(s, 'c1'), ['a1', 'a2', 'a2b', 'a3', 'u1', 'u2', 'u2b', 'u3'])
  assert.strictEqual(s.messages.find((m) => m.mid === 'u2b')?.parentMid, 'a1', 'parentMid travels with the row')
  const { changeset, report } = merge(a, b, opts)
  assert.deepStrictEqual(changeset.messages.map((m) => m.mid).sort(), ['a3', 'u3'], 'only what A lacks')
  assert.strictEqual(report.messages, 2)
})

test('messages from the peer never carry its local seq', () => {
  const a = empty(); a.conversations = [conv('c1', 1)]
  const b = empty(); b.conversations = [conv('c1', 1)]
  b.messages = [msg('c1', 'u1', null, 1, { seq: 42 })]
  const { changeset } = merge(a, b, opts)
  assert.strictEqual(changeset.messages.length, 1)
  assert.ok(!('seq' in changeset.messages[0]))
})

test('projects: LWW on updatedAt; an equal updatedAt picks the same winner on both devices', () => {
  const a = empty(); a.projects = [proj('p1', 5, 'Old')]
  const b = empty(); b.projects = [proj('p1', 9, 'New')]
  assert.strictEqual(converge(a, b).projects[0].name, 'New')
  const c = empty(); c.projects = [proj('p1', 7, 'Alpha')]
  const d = empty(); d.projects = [proj('p1', 7, 'Beta')]
  converge(c, d) // the tie: same result on both sides (asserted inside)
})

test('conversation row: LWW on its mutable fields, identity pinned, checkpoints united by anchor', () => {
  const a = empty()
  a.conversations = [conv('c1', 5, { title: 'Mine', checkpoints: { x1: { text: 'A summary', atMid: 'x3' } } })]
  const b = empty()
  b.conversations = [conv('c1', 9, {
    title: 'Theirs', model: 'n', projectId: 'p-other', createdAt: 99, lastPromptTokens: 7,
    checkpoints: { y1: { text: 'B summary', atMid: 'y2' } },
  })]
  const { changeset } = merge(a, b, opts)
  const row = changeset.conversations[0]
  assert.strictEqual(row.title, 'Theirs')
  assert.strictEqual(row.model, 'n')
  assert.strictEqual(row.lastPromptTokens, 7)
  assert.strictEqual(row.updatedAt, 9)
  assert.strictEqual(row.projectId, 'root', 'projectId never comes from the peer')
  assert.strictEqual(row.createdAt, 1, 'createdAt never comes from the peer')
  assert.deepStrictEqual(Object.keys(row.checkpoints ?? {}).sort(), ['x1', 'y1'], 'both branches keep their checkpoint')
})

test('checkpoints: the same anchor compacted on both devices converges to one text', () => {
  const a = empty(); a.conversations = [conv('c1', 5, { checkpoints: { x1: { text: 'from A', atMid: 'x3' } } })]
  const b = empty(); b.conversations = [conv('c1', 5, { checkpoints: { x1: { text: 'from B', atMid: 'x4' } } })]
  const s = converge(a, b)
  assert.strictEqual(Object.keys(s.conversations[0].checkpoints ?? {}).length, 1)
})

test('a conversation tombstone newer than the row deletes the row and its messages; an older one loses', () => {
  const a = empty(); a.conversations = [conv('c1', 5)]
  a.messages = [msg('c1', 'u1', null, 1)]
  const b = empty(); b.tombstones = { 'conv:c1': 6 }
  const { changeset } = merge(a, b, opts)
  assert.deepStrictEqual(changeset.deletes.conversations, ['c1'])
  assert.deepStrictEqual(changeset.deletes.messages, ['c1|u1'])
  assert.deepStrictEqual(changeset.tombstones, { 'conv:c1': 6 })
  const s = converge(a, b)
  assert.deepStrictEqual(s.conversations, [])
  assert.deepStrictEqual(s.messages, [])
  // The row was written AFTER the delete on the other device: it lives.
  const c = empty(); c.conversations = [conv('c1', 9)]
  const live = converge(c, b)
  assert.strictEqual(live.conversations.length, 1)
  assert.strictEqual(live.tombstones['conv:c1'], 6, 'tombstones are united, never dropped')
})

test('a message of a deleted conversation is never re-imported', () => {
  const a = empty(); a.tombstones = { 'conv:c1': 9 }
  const b = empty(); b.conversations = [conv('c1', 5)]
  b.messages = [msg('c1', 'u1', null, 1)]
  const { changeset } = merge(a, b, opts)
  assert.deepStrictEqual(changeset.conversations, [])
  assert.deepStrictEqual(changeset.messages, [])
})

test('the root project is never deleted', () => {
  const a = empty(); a.projects = [proj('root', 1)]
  const b = empty(); b.tombstones = { 'proj:root': 50 }
  const { changeset } = merge(a, b, opts)
  assert.deepStrictEqual(changeset.deletes.projects, [])
})

test('orphans of a deleted project: conversations and wiki entries dropped and tombstoned', () => {
  const a = empty()
  a.projects = [proj('p1', 5)]
  a.conversations = [conv('c1', 7, { projectId: 'p1' })]
  a.messages = [msg('c1', 'u1', null, 1)]
  a.wiki = [wiki('w1', 7, { namespace: 'p1' })]
  const b = empty(); b.tombstones = { 'proj:p1': 6 }
  const { changeset } = merge(a, b, opts)
  assert.deepStrictEqual(changeset.deletes.projects, ['p1'])
  assert.deepStrictEqual(changeset.deletes.conversations, ['c1'], 'even if the conversation is newer than the delete')
  assert.deepStrictEqual(changeset.deletes.wiki, ['w1'])
  assert.ok(changeset.tombstones['conv:c1'] && changeset.tombstones['wiki:w1'], 'orphans are tombstoned too')
  converge(a, b)
})

test('wiki: LWW on updatedAt, tombstones, ties converge', () => {
  const a = empty(); a.wiki = [wiki('w1', 5, { content: 'old' })]
  const b = empty(); b.wiki = [wiki('w1', 8, { content: 'new' })]
  assert.strictEqual(converge(a, b).wiki[0].content, 'new')
  const c = empty(); c.wiki = [wiki('w1', 5, { content: 'one' })]
  const d = empty(); d.wiki = [wiki('w1', 5, { content: 'two' })]
  converge(c, d)
  const e = empty(); e.tombstones = { 'wiki:w1': 9 }
  assert.deepStrictEqual(converge(a, e).wiki, [])
})

test('wiki revisions: united, then the 10 newest per entry by (ts, id) on both devices; a deleted entry takes them along', () => {
  const a = empty(); a.wiki = [wiki('w1', 50)]
  const b = empty(); b.wiki = [wiki('w1', 50)]
  for (let i = 0; i < 8; i++) a.wikiRevisions.push(rev(`ra${i}`, 'w1', i * 2))
  for (let i = 0; i < 8; i++) b.wikiRevisions.push(rev(`rb${i}`, 'w1', i * 2)) // same ts, other ids: ties on ts
  const s = converge(a, b)
  assert.strictEqual(s.wikiRevisions.length, 10)
  const kept = s.wikiRevisions.map((r) => r.id).sort()
  assert.deepStrictEqual(kept, ['ra3', 'ra4', 'ra5', 'ra6', 'ra7', 'rb3', 'rb4', 'rb5', 'rb6', 'rb7'])
  const gone = empty(); gone.tombstones = { 'wiki:w1': 60 }
  assert.deepStrictEqual(converge(a, gone).wikiRevisions, [])
})

test('tombstones: united at max ts', () => {
  const a = empty(); a.tombstones = { 'conv:x': 5, 'wiki:y': 9 }
  const b = empty(); b.tombstones = { 'conv:x': 7, 'proj:z': 3 }
  const { changeset } = merge(a, b, opts)
  assert.deepStrictEqual(changeset.tombstones, { 'conv:x': 7, 'proj:z': 3 })
  assert.deepStrictEqual(converge(a, b).tombstones, { 'conv:x': 7, 'proj:z': 3, 'wiki:y': 9 })
})

test('merge is pure: the inputs are not mutated', () => {
  const a = empty(); a.conversations = [conv('c1', 5, { checkpoints: { x: { text: 't', atMid: 'x' } } })]
  const b = empty(); b.conversations = [conv('c1', 9, { checkpoints: { y: { text: 'u', atMid: 'y' } } })]
  b.messages = [msg('c1', 'u1', null, 1, { seq: 3 })]
  const before = JSON.stringify([a, b])
  merge(a, b, opts)
  assert.strictEqual(JSON.stringify([a, b]), before)
})

// ---- differential sync: a session only carries the entities in play ----
// A project that changed on neither side is in neither input. It is NOT
// deleted: only a `proj:` tombstone deletes a project (and makes orphans).

test('a project not in play is not deleted: its conversations and wiki entries live on', () => {
  const a = empty()
  a.conversations = [conv('c1', 5, { projectId: 'p1' })]
  a.wiki = [wiki('w1', 5, { namespace: 'p1' })]
  const b = empty()
  b.conversations = [conv('c1', 9, { projectId: 'p1', title: 'New' })]
  b.messages = [msg('c1', 'u1', null, 1)]
  b.wiki = [wiki('w1', 9, { namespace: 'p1', content: 'newer' })]
  const { changeset } = merge(a, b, opts)
  for (const k of ['projects', 'conversations', 'messages', 'wiki', 'wikiRevisions'] as const) {
    assert.deepStrictEqual(changeset.deletes[k], [], `deletes.${k}`)
  }
  assert.deepStrictEqual(changeset.tombstones, {}, 'no tombstone invented')
  assert.strictEqual(changeset.conversations[0]?.title, 'New')
  assert.strictEqual(changeset.messages.length, 1)
  assert.strictEqual(changeset.wiki[0]?.content, 'newer')
  converge(a, b)
})

test('a project tombstone alone (the row in neither input) still makes orphans', () => {
  const a = empty()
  a.conversations = [conv('c1', 7, { projectId: 'p1' })]
  a.wiki = [wiki('w1', 7, { namespace: 'p1' })]
  const b = empty(); b.tombstones = { 'proj:p1': 6 }
  const { changeset } = merge(a, b, opts)
  assert.deepStrictEqual(changeset.deletes.conversations, ['c1'])
  assert.deepStrictEqual(changeset.deletes.wiki, ['w1'])
  converge(a, b)
})

// Contract: `local.projects` holds EVERY local project (they are few; the
// apply re-reads them all). A `proj:` tombstone that lost long ago to a
// newer row must keep losing even when that project is not in play.
test('a project tombstone that lost to a newer row keeps losing (local.projects is complete)', () => {
  const a = empty()
  a.projects = [proj('p1', 9)] // alive, newer than the old delete, unchanged
  a.conversations = [conv('c1', 5, { projectId: 'p1' })]
  a.tombstones = { 'proj:p1': 6 }
  const b = empty()
  b.conversations = [conv('c1', 8, { projectId: 'p1', title: 'Newer' })]
  b.tombstones = { 'proj:p1': 6 }
  const { changeset } = merge(a, b, opts)
  assert.deepStrictEqual(changeset.deletes.conversations, [])
  assert.deepStrictEqual(changeset.deletes.projects, [])
  assert.strictEqual(changeset.conversations[0]?.title, 'Newer')
})

// ---- vectors ride the wiki row; they are derived, never lost ---------------
// (No separate embeddings table — the vectors stay on
// the row, travel as Float32 on the wire, and are kept when the text is the
// same.)

test('a newer peer row WITHOUT vectors keeps the local vectors when the text is the same', () => {
  const vectors = { model: 'e', vectors: [[0.5, 0.25]] }
  const a = empty(); a.wiki = [wiki('w1', 5, { embedding: vectors })]
  const b = empty(); b.wiki = [wiki('w1', 9)] // same text, re-saved on B, not embedded yet
  const { changeset } = merge(a, b, opts)
  assert.strictEqual(changeset.wiki[0]?.updatedAt, 9)
  assert.deepStrictEqual(changeset.wiki[0]?.embedding, vectors)
  // The other direction: B takes A's vectors for its own (newer) row.
  const back = merge(b, a, opts).changeset
  assert.deepStrictEqual(back.wiki.map((w) => [w.updatedAt, w.embedding]), [[9, vectors]])
})

test('vectors of an older text are never glued onto a new text', () => {
  const a = empty(); a.wiki = [wiki('w1', 5, { embedding: { model: 'e', vectors: [[1]] } })]
  const b = empty(); b.wiki = [wiki('w1', 9, { content: 'rewritten' })]
  const { changeset } = merge(a, b, opts)
  assert.strictEqual(changeset.wiki[0]?.content, 'rewritten')
  assert.strictEqual(changeset.wiki[0]?.embedding, undefined)
})
