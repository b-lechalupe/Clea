// Cross-device sync V2 — capture: this device's whole synced state.
//
// What runSessionV2 digests and sends, read straight from Dexie. (The apply
// side does NOT reuse it: apply-v2.ts re-reads the rows in play inside its own
// transaction, so a write made during the session survives.)
//
// Two V2 details:
//
//   * every message leaves with its TREE EDGES. `withLegacyEdges` (lib/tree)
//     fills the `parentMid` a pre-v7 row never got — its place in seq order —
//     and the `mid` a row without one lacks, so a device still holding old
//     rows sends the SAME `[mid, parentMid]` list as one that wrote them
//     properly. The digests then agree and the conversation is one tree on
//     both sides, instead of a chain here and an orphan there.
//   * confidential conversations never leave the device. They are never
//     persisted at all (db.ts, `ConversationRow.confidential`), so reading
//     the tables cannot reach them.
//
// The shared settings ride along as ONE store read from kv "shared": they
// are a handful of fields, not rows, so there is nothing to gate.

import { db } from '../db.ts'
import { withLegacyEdges } from '../tree.ts'
import type { SyncState } from './merge-v2.ts'
import type { SharedSettings } from './shared.ts'

export async function captureV2(): Promise<SyncState> {
  const [projects, conversations, rows, wiki, wikiRevisions, tombs, settings] = await Promise.all([
    db.projects.toArray(),
    db.conversations.toArray(),
    // Primary-key order = `seq`, the insertion order withLegacyEdges chains on.
    db.messages.toArray(),
    db.wiki.toArray(),
    db.wikiRevisions.toArray(),
    db.tombstones.toArray(),
    db.kv.get('shared').then((row) => row?.value as SharedSettings | undefined),
  ])
  const tombstones: Record<string, number> = {}
  for (const t of tombs) tombstones[t.key] = t.ts
  const byConversation = new Map<string, typeof rows>()
  for (const row of rows) {
    const list = byConversation.get(row.conversationId)
    if (list) list.push(row)
    else byConversation.set(row.conversationId, [row])
  }
  const messages = [...byConversation.values()].flatMap(withLegacyEdges)
  return { projects, conversations, messages, wiki, wikiRevisions, tombstones, settings }
}
