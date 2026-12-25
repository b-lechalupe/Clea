// Sync V2— convergence fuzz of the merge.
//   node --test tests/merge-v2-fuzz.test.ts
// Random pairs (and triples) of FULL device states, merged both ways: they
// must converge, the merge must stay pure and idempotent, a self-merge
// writes nothing, no peer seq travels, no live entry keeps > 10 revisions.
// (Partial, differential inputs are covered by tests/merge-v2.test.ts.)
// Realistic model: a conversation's projectId / createdAt and a wiki entry's
// namespace are fixed at creation, so both devices agree on them; versions,
// content, checkpoints, messages, revisions and markers do vary.
import test from 'node:test'
import assert from 'node:assert'
import { merge, type Changeset, type SyncState } from '../src/lib/sync/merge-v2.ts'
import type { ConversationRow, MessageRow, ProjectRow, WikiRevisionRow, WikiRow } from '../src/lib/db.ts'

const opts = { now: 1 }
const lcg = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
const some = <T>(a: T[], r: () => number): T => a[Math.floor(r() * a.length)]
/** Optional on purpose (a project row may lack updatedAt); never for a
 *  field the row types require. */
const opt = <T>(a: T[], r: () => number): T | undefined => (r() < 0.3 ? undefined : some(a, r))

function shape(seed: number) {
  const r = lcg(seed)
  const s = {
    convProject: {} as Record<string, string>,
    wikiNamespace: {} as Record<string, string>,
  }
  for (const id of ['c1', 'c2', 'c3']) s.convProject[id] = some(['root', 'p1', 'p2'], r)
  for (const id of ['w1', 'w2']) s.wikiNamespace[id] = some(['root', 'p1', 'p2'], r)
  return s
}

function state(seed: number, sh: ReturnType<typeof shape>): SyncState {
  const r = lcg(seed)
  const s: SyncState = { projects: [], conversations: [], messages: [], wiki: [], wikiRevisions: [], tombstones: {} }
  for (const id of ['root', 'p1', 'p2']) if (r() < 0.8) s.projects.push({ id, name: 'n' + Math.floor(r() * 3), systemPrompt: '', model: 'm', createdAt: 1, updatedAt: opt([1, 5, 5, 9], r) })
  for (const id of ['c1', 'c2', 'c3']) {
    if (r() < 0.8) {
      const row: ConversationRow = { id, projectId: sh.convProject[id], title: 't' + Math.floor(r() * 3), confidential: false, model: 'm', createdAt: 1, updatedAt: some([1, 5, 5, 9], r) }
      if (r() < 0.4) row.checkpoints = { x1: { text: 'cp' + Math.floor(r() * 3), atMid: 'x0' }, y2: { text: 'cp' + Math.floor(r() * 3), atMid: 'y1' } }
      s.conversations.push(row)
    }
    for (const mid of ['u1', 'a1', 'u2', 'a2']) if (r() < 0.7) s.messages.push({ conversationId: id, mid, parentMid: 'u1', role: 'user', content: mid, createdAt: 1 })
  }
  for (const id of ['w1', 'w2']) {
    if (r() < 0.8) s.wiki.push({ id, namespace: sh.wikiNamespace[id], title: 't', content: 'c' + Math.floor(r() * 3), tags: [], source: 'user', createdAt: 1, updatedAt: some([1, 5, 5, 9], r) })
    for (let i = 0; i < 12; i++) if (r() < 0.6) s.wikiRevisions.push({ id: `${id}r${i}`, entryId: id, title: 't', content: 'c', ts: i * 2 })
  }
  for (const k of ['proj:p1', 'proj:p2', 'conv:c1', 'conv:c2', 'wiki:w1']) if (r() < 0.25) s.tombstones[k] = some([1, 5, 9, 20], r)
  return s
}

const key = {
  projects: (r: ProjectRow) => r.id, conversations: (r: ConversationRow) => r.id,
  messages: (m: MessageRow) => `${m.conversationId}|${m.mid}`,
  wiki: (r: WikiRow) => r.id, wikiRevisions: (r: WikiRevisionRow) => r.id,
}
function applied(s: SyncState, c: Changeset): SyncState {
  const up = <T>(rows: T[], ups: T[], del: string[], k: (r: T) => string) => {
    const m = new Map(rows.map((r) => [k(r), r]))
    for (const d of del) m.delete(d)
    for (const u of ups) m.set(k(u), u)
    return [...m.values()].sort((x, y) => (k(x) < k(y) ? -1 : 1))
  }
  return {
    projects: up(s.projects, c.projects, c.deletes.projects, key.projects),
    conversations: up(s.conversations, c.conversations, c.deletes.conversations, key.conversations),
    messages: up(s.messages, c.messages, c.deletes.messages, key.messages).map(({ seq: _s, ...rest }) => rest as MessageRow),
    wiki: up(s.wiki, c.wiki, c.deletes.wiki, key.wiki),
    wikiRevisions: up(s.wikiRevisions, c.wikiRevisions, c.deletes.wikiRevisions, key.wikiRevisions),
    tombstones: { ...s.tombstones, ...c.tombstones },
  }
}
const sorted = (x: SyncState): SyncState => {
  const by = (k: (r: any) => string) => (u: any, v: any) => (k(u) < k(v) ? -1 : 1)
  return {
    projects: [...x.projects].sort(by(key.projects)), conversations: [...x.conversations].sort(by(key.conversations)),
    messages: [...x.messages].sort(by(key.messages)), wiki: [...x.wiki].sort(by(key.wiki)),
    wikiRevisions: [...x.wikiRevisions].sort(by(key.wikiRevisions)),
    tombstones: Object.fromEntries(Object.entries(x.tombstones).sort()),
  }
}
const dump = (x: SyncState) => JSON.stringify({
  p: x.projects.map((r) => [r.id, r.updatedAt ?? r.createdAt]),
  c: x.conversations.map((r) => [r.id, r.projectId, r.updatedAt, Object.keys(r.checkpoints ?? {}).join('+')]),
  m: x.messages.map((r) => r.conversationId + '|' + r.mid).sort(),
  w: x.wiki.map((r) => [r.id, r.namespace, r.updatedAt]),
  rv: x.wikiRevisions.map((r) => r.id).sort(), t: x.tombstones,
})

/** 1 000 seeds keep the unit suite fast; raise it when touching the merge. */
const SEEDS = 1000

test('random device states converge (pairs and three devices), pure, idempotent', () => {
  let checked = 0
  for (let seed = 1; seed <= SEEDS; seed++) {
    const sh = shape(seed)
    const a = state(seed, sh)
    const b = state(seed + 7919, sh)
    const before = JSON.stringify([a, b])
    const cab = merge(a, b, opts)
    const cba = merge(b, a, opts)
    const onA = applied(a, cab.changeset)
    const onB = applied(b, cba.changeset)
    assert.deepStrictEqual(sorted(onA), sorted(onB), `seed ${seed}: the two devices diverge`)
    assert.strictEqual(JSON.stringify([a, b]), before, `seed ${seed}: inputs mutated`)
    assert.deepStrictEqual(sorted(applied(onA, cab.changeset)), sorted(onA), `seed ${seed}: not idempotent`)
    const self = merge(onA, onB, opts)
    for (const k of ['projects', 'conversations', 'messages', 'wiki', 'wikiRevisions'] as const)
      assert.deepStrictEqual([...self.changeset[k], ...self.changeset.deletes[k]], [], `seed ${seed}: self-merge writes ${k}`)
    assert.deepStrictEqual(self.changeset.tombstones, {}, `seed ${seed}: self-merge writes tombstones`)
    for (const m of [...cab.changeset.messages, ...cba.changeset.messages])
      assert.ok(!('seq' in m), `seed ${seed}: a peer seq travelled`)
    // Invariant: after an apply, no live entry keeps more than KEEP_REVISIONS.
    const live = new Set(onA.wiki.map((w) => w.id))
    const per = new Map<string, number>()
    for (const r of onA.wikiRevisions) if (live.has(r.entryId)) per.set(r.entryId, (per.get(r.entryId) ?? 0) + 1)
    for (const [id, n] of per) assert.ok(n <= 10, `seed ${seed}: entry ${id} keeps ${n} revisions`)
    // Three devices, pairwise syncs until stable: they must end up identical.
    const dev = [a, b, state(seed + 13, sh)]
    for (let round = 0; round < 6; round++) {
      let changed = false
      for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) {
        const before = [JSON.stringify(dev[i]), JSON.stringify(dev[j])]
        // A session is symmetric: BOTH sides merge and apply.
        dev[i] = applied(dev[i], merge(dev[i], dev[j], opts).changeset)
        dev[j] = applied(dev[j], merge(dev[j], dev[i], opts).changeset)
        if (before[0] !== JSON.stringify(dev[i]) || before[1] !== JSON.stringify(dev[j])) changed = true
      }
      if (!changed) break
    }
    for (const [i, d] of dev.entries()) {
      assert.deepStrictEqual(sorted(d), sorted(dev[0]), `seed ${seed}: device ${i} differs\n${dump(dev[0])}\n${dump(d)}`)
    }
    checked++
  }
  assert.strictEqual(checked, SEEDS)
})
