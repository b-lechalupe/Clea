// Conversation trees — the pure half of Sync V2.
//
// Every message has a parent (`parentMid`, null for a first message); an edit
// or a regenerate adds a SIBLING, nothing is deleted. What the UI shows and
// what the model gets is one PATH from a root to a leaf, so the store can keep
// a flat array (the shown path) while the rows themselves form a tree.
//
// Two rules shape this module:
//
//   * DEFAULT BRANCH: the one holding the newest message —
//     max `createdAt`, tie broken by the larger `mid`, so every device picks
//     the same branch without talking to each other. Nothing is stored.
//   * REACHABILITY: a row whose parent never arrived (a peer sent a child of a
//     message this device does not have) is kept, but it is not connected to a
//     root, so it is never on a path and never the newest leaf. It comes alive
//     as soon as the missing parent is merged in — nothing here to clean up.
//
// Pure and typed on `T extends TreeNode` so the store can hand it its own
// MessageRow (with content, role, …) and get the very same rows back.

export interface TreeNode {
  mid: string
  parentMid: string | null
  createdAt: number
}

export interface Tree<T extends TreeNode> {
  /** Every row, reachable or not: a later merge only has to rebuild. */
  byMid: Map<string, T>
  /** Children of a mid, sorted (createdAt, then mid); the roots under `null`.
   *  Built once here so every reader sees the same order on every device. */
  children: Map<string | null, T[]>
  /** Per mid: the newest reachable leaf of its subtree. Computed once in
   *  buildTree, so extendToLeaf walks the branch instead of re-scanning it. */
  bestLeaf: Map<string, T>
  /** The newest reachable leaf of the whole tree: the default branch's tip. */
  newest: T | undefined
}

/** A row that may not carry its tree edges yet (a pre-v7 writer, an e2e
 *  seed, a Sync V1 row). */
export interface UnlinkedRow {
  conversationId: string
  seq?: number
  mid?: string
  parentMid?: string | null
}

/** The tree edges a conversation's rows are missing when no writer gave them
 *  one (Sync V2): `rows` IN SEQ ORDER, and a row whose `parentMid` FIELD
 *  is absent hangs under the previous row — `null` stays a real root. A row
 *  with no `mid` gets the v5 backfill id (`legacy:<conv>:<seq>`, db.ts), the
 *  same value the merge computes. Pure, no DB: the store (setActive,
 *  maybeCompact) and the conv tools share it, so old data reads the same
 *  everywhere. */
export function withLegacyEdges<T extends UnlinkedRow>(
  rows: T[],
): (T & { mid: string; parentMid: string | null })[] {
  let prev: string | null = null
  return rows.map((row) => {
    const mid = row.mid ?? `legacy:${row.conversationId}:${row.seq}`
    const parentMid = row.parentMid === undefined ? prev : row.parentMid
    prev = mid
    return { ...row, mid, parentMid }
  })
}

/** Deterministic across devices: createdAt, then mid by code unit — NOT
 *  localeCompare, which is not stable across locales. */
function byOrder<T extends TreeNode>(a: T, b: T): number {
  return a.createdAt - b.createdAt || (a.mid < b.mid ? -1 : a.mid > b.mid ? 1 : 0)
}

/** Is leaf `a` newer than leaf `b`? Same rule as the default branch. */
function isLeafNewer(a: TreeNode, b: TreeNode): boolean {
  return a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.mid > b.mid)
}

/** The newest leaf of `node`'s subtree. Every reachable node has one; an
 *  unreachable row is never asked, so the fallback never shows. */
function best<T extends TreeNode>(tree: Tree<T>, node: T): T {
  return tree.bestLeaf.get(node.mid) ?? node
}

export function buildTree<T extends TreeNode>(rows: T[]): Tree<T> {
  const byMid = new Map<string, T>()
  for (const row of rows) byMid.set(row.mid, row)

  const children = new Map<string | null, T[]>()
  for (const row of rows) {
    // Orphans stay in byMid only: no edge, so no path leads to them.
    if (row.parentMid !== null && !byMid.has(row.parentMid)) continue
    const list = children.get(row.parentMid)
    if (list) list.push(row)
    else children.set(row.parentMid, [row])
  }
  for (const list of children.values()) list.sort(byOrder)

  // Breadth order from the roots, so a child is always seen after its parent:
  // walked backwards it is a valid post-order, without recursion and without
  // walking an orphan subtree (unreachable rows are simply never queued).
  const order: T[] = []
  const queue: T[] = [...(children.get(null) ?? [])]
  for (let i = 0; i < queue.length; i++) {
    order.push(queue[i])
    const kids = children.get(queue[i].mid)
    if (kids) queue.push(...kids)
  }

  const bestLeaf = new Map<string, T>()
  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i]
    const kids = children.get(node.mid)
    if (!kids?.length) {
      bestLeaf.set(node.mid, node) // a leaf is its own best
      continue
    }
    let leaf = bestLeaf.get(kids[0].mid) ?? node
    for (const kid of kids) {
      const candidate = bestLeaf.get(kid.mid) ?? node
      if (isLeafNewer(candidate, leaf)) leaf = candidate
    }
    bestLeaf.set(node.mid, leaf)
  }

  let newest: T | undefined
  for (const root of children.get(null) ?? []) {
    const leaf = bestLeaf.get(root.mid)
    if (leaf && (!newest || isLeafNewer(leaf, newest))) newest = leaf
  }

  return { byMid, children, bestLeaf, newest }
}

/** Root → `mid`. Empty for an unknown mid, and for a row cut off from a root
 *  (its parent never arrived): a broken chain is not a path. */
export function pathTo<T extends TreeNode>(tree: Tree<T>, mid: string): T[] {
  const path: T[] = []
  let node: T | undefined = tree.byMid.get(mid)
  while (node) {
    path.push(node)
    if (node.parentMid === null) break
    node = tree.byMid.get(node.parentMid)
    if (!node) return [] // ancestor missing: unreachable
  }
  return path.reverse()
}

/** The branch the UI opens on: the default one. */
export function defaultPath<T extends TreeNode>(tree: Tree<T>): T[] {
  const leaf = tree.newest
  return leaf ? pathTo(tree, leaf.mid) : []
}

/** `pathTo(mid)`, then down the branches holding the newest message of each
 *  subtree — switching to a version shows it down to ITS newest leaf, so the
 *  reader never lands on a dead end while an answer exists below. */
export function extendToLeaf<T extends TreeNode>(tree: Tree<T>, mid: string): T[] {
  const path = pathTo(tree, mid)
  let tip = path[path.length - 1]
  if (!tip) return []
  for (;;) {
    const kids = tree.children.get(tip.mid)
    if (!kids?.length) return path
    let next = kids[0]
    for (const kid of kids) if (isLeafNewer(best(tree, kid), best(tree, next))) next = kid
    path.push(next)
    tip = next
  }
}

/** The reachable leaves, oldest first (createdAt, then mid): the branches of
 *  a conversation. A row cut off from a root (its parent never arrived) is
 *  not a branch — no path leads to it. */
export function leaves<T extends TreeNode>(tree: Tree<T>): T[] {
  const out: T[] = []
  for (const row of tree.byMid.values()) {
    if (tree.children.has(row.mid)) continue // not a leaf
    if (pathTo(tree, row.mid).length) out.push(row)
  }
  return out.sort(byOrder)
}

/** The children of `mid`'s parent — the navigator's "‹ 2/3 ›" list, `mid`
 *  included. Two roots are siblings; an unreachable row has none. */
export function siblings<T extends TreeNode>(tree: Tree<T>, mid: string): T[] {
  const node = tree.byMid.get(mid)
  if (!node) return []
  return tree.children.get(node.parentMid) ?? []
}

/** The deepest checkpointed mid ON this path: branches sharing a
 *  prefix share its checkpoint, another branch's checkpoint says nothing
 *  about this path. */
export function deepestCheckpoint(path: TreeNode[], checkpoints: Record<string, unknown>): string | undefined {
  for (let i = path.length - 1; i >= 0; i--) if (path[i].mid in checkpoints) return path[i].mid
  return undefined
}