// Sync V2— conversation trees, the pure part.
//   node --test tests/tree.test.ts
// Every message has a parent (`parentMid`, null for a first message). An
// edit or a regenerate adds a SIBLING; nothing is deleted. What the UI
// shows, and what the model gets, is one PATH from a root to a leaf.
// Default branch: the one holding the newest message.
import test from 'node:test'
import assert from 'node:assert'
import {
  buildTree,
  defaultPath,
  deepestCheckpoint,
  extendToLeaf,
  pathTo,
  siblings,
  type TreeNode,
} from '../src/lib/tree.ts'

const n = (mid: string, parentMid: string | null, createdAt: number): TreeNode => ({ mid, parentMid, createdAt })
const mids = (rows: TreeNode[]) => rows.map((r) => r.mid)

// The conversation used by most tests (createdAt in brackets):
//
//   u1[1] ── a1[2] ── u2[3] ── a2[4]
//        │        └─ u2b[5] ── a2b[6]        (u2 edited: a sibling question)
//        └─ a1b[7]                           (a1 regenerated: a sibling answer)
//
// Newest message: a1b (7) → the default branch is u1 → a1b.
const CONV = [
  n('u1', null, 1), n('a1', 'u1', 2), n('u2', 'a1', 3), n('a2', 'u2', 4),
  n('u2b', 'a1', 5), n('a2b', 'u2b', 6), n('a1b', 'u1', 7),
]

test('a linear conversation is one path, in order, whatever the row order', () => {
  const rows = [n('c', 'b', 3), n('a', null, 1), n('b', 'a', 2)]
  const t = buildTree(rows)
  assert.deepStrictEqual(mids(defaultPath(t)), ['a', 'b', 'c'])
  assert.deepStrictEqual(mids(pathTo(t, 'b')), ['a', 'b'])
})

test('an empty conversation has an empty path and no newest leaf', () => {
  const t = buildTree([])
  assert.deepStrictEqual(defaultPath(t), [])
  assert.strictEqual(t.newest, undefined)
})

test('default branch = the one holding the newest message (here: a regenerated answer)', () => {
  const t = buildTree(CONV)
  assert.strictEqual(t.newest?.mid, 'a1b')
  assert.deepStrictEqual(mids(defaultPath(t)), ['u1', 'a1b'])
})

test('the newest message decides, not the insertion order of the rows', () => {
  const t = buildTree([...CONV].reverse())
  assert.deepStrictEqual(mids(defaultPath(t)), ['u1', 'a1b'])
})

test('two leaves with the same createdAt: the larger mid wins, on every device', () => {
  const rows = [n('r', null, 1), n('x', 'r', 5), n('y', 'r', 5)]
  assert.strictEqual(buildTree(rows).newest?.mid, 'y')
  assert.strictEqual(buildTree([...rows].reverse()).newest?.mid, 'y')
})

test('siblings: ordered by createdAt then mid, the message itself included', () => {
  const t = buildTree(CONV)
  assert.deepStrictEqual(mids(siblings(t, 'a1')), ['a1', 'a1b'])
  assert.deepStrictEqual(mids(siblings(t, 'a1b')), ['a1', 'a1b'])
  assert.deepStrictEqual(mids(siblings(t, 'u2b')), ['u2', 'u2b'])
  assert.deepStrictEqual(mids(siblings(t, 'a2')), ['a2'], 'a message without a sibling is alone')
  const tie = buildTree([n('r', null, 1), n('y', 'r', 5), n('x', 'r', 5)])
  assert.deepStrictEqual(mids(siblings(tie, 'x')), ['x', 'y'], 'same createdAt: by mid')
})

test('editing the FIRST question makes a sibling root; both roots are siblings', () => {
  const rows = [n('q', null, 1), n('a', 'q', 2), n('q2', null, 3), n('a2', 'q2', 4)]
  const t = buildTree(rows)
  assert.deepStrictEqual(mids(siblings(t, 'q')), ['q', 'q2'])
  assert.deepStrictEqual(mids(defaultPath(t)), ['q2', 'a2'])
  assert.deepStrictEqual(mids(extendToLeaf(t, 'q')), ['q', 'a'])
})

test('extendToLeaf: switching to a version shows it down to ITS newest leaf', () => {
  const t = buildTree(CONV)
  // The navigator moves from a1b back to a1: the path continues under a1,
  // down the branch holding the newest message of THAT subtree (u2b, a2b).
  assert.deepStrictEqual(mids(extendToLeaf(t, 'a1')), ['u1', 'a1', 'u2b', 'a2b'])
  // Then from u2b back to u2: under u2 only.
  assert.deepStrictEqual(mids(extendToLeaf(t, 'u2')), ['u1', 'a1', 'u2', 'a2'])
  // A leaf extends to itself.
  assert.deepStrictEqual(mids(extendToLeaf(t, 'a2')), ['u1', 'a1', 'u2', 'a2'])
})

test('unknown mids give empty results', () => {
  const t = buildTree(CONV)
  assert.deepStrictEqual(pathTo(t, 'nope'), [])
  assert.deepStrictEqual(extendToLeaf(t, 'nope'), [])
  assert.deepStrictEqual(siblings(t, 'nope'), [])
})

test('a message whose parent is missing is unreachable: kept, never shown', () => {
  // A peer may hold a child of a message this device never received.
  const rows = [n('r', null, 1), n('a', 'r', 2), n('lost', 'ghost', 9)]
  const t = buildTree(rows)
  assert.strictEqual(t.newest?.mid, 'a', 'the newest REACHABLE leaf')
  assert.deepStrictEqual(mids(defaultPath(t)), ['r', 'a'])
})

test('deepestCheckpoint: the deepest checkpointed mid ON the path, or undefined', () => {
  const t = buildTree(CONV)
  const path = extendToLeaf(t, 'u2') // u1 a1 u2 a2
  assert.strictEqual(deepestCheckpoint(path, { u1: 1, u2: 1 }), 'u2')
  assert.strictEqual(deepestCheckpoint(path, { a1: 1 }), 'a1', 'a shared prefix shares its checkpoint')
  // A checkpoint taken on another branch is ignored here.
  assert.strictEqual(deepestCheckpoint(path, { a2b: 1 }), undefined)
  assert.strictEqual(deepestCheckpoint(path, {}), undefined)
})

test('buildTree does not reorder or mutate the input rows', () => {
  const rows = [...CONV].reverse()
  const before = JSON.stringify(rows)
  buildTree(rows)
  assert.strictEqual(JSON.stringify(rows), before)
})
