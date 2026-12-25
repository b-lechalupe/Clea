// Sync V2 — apply: write a peer session back to the local DB
//
// applyV2(peer, {now}) reads the local rows of the entities IN PLAY, re-runs
// the pure merge (lib/sync/merge-v2.ts) on them, and writes the changeset —
// upserts by primary key, deletes by key, markers — inside ONE rw
// transaction over every synced table. A crash mid-apply rolls the whole
// thing back: there is no half-written session.
//
// Why the merge runs INSIDE the transaction (the V1 rule): the session
// takes minutes, and writes made during it (a streamed answer, a note, a
// rename) landed after the capture the peer digests were built from. Dexie
// joins the transaction, so re-reading here cannot interleave with the
// write: those rows enter the merge as ordinary LWW / union cases and
// survive, instead of being clobbered by a snapshot taken too early.
//
// Why no `seq` renumbering: `seq` is this device's own insertion order and
// the peer's is its own — neither is a thread order any more, the shown and
// sent thread is the `parentMid` path. So peer messages are ADDED with
// a local seq (`bulkAdd`, no key) and existing rows keep theirs: nothing is
// rewritten, and the open conversation is never rebuilt.
//
// The commit is the boundary: what it wrote is refreshed on screen after it
// committed (lib/sync/refresh-v2.ts) — in place, never `setActive()`
// — and a UI failure there is logged, never turned into a data failure.
// Inside the transaction, though, this module stays DB-only: no Pinia.

import { db } from '../db.ts'
import type { Settings } from '../../stores/settings.ts'
import { merge, type Changeset, type MergeOptions, type MergeReport, type SyncState } from './merge-v2.ts'
import { refreshAfterSync } from './refresh-v2.ts'
import { settingsFromShared, type SharedSettings } from './shared.ts'

/** The local half of a merge: the entities in play, read inside the
 *  transaction so a write made during the session is part of it.
 *
 *  A session carries only what the PEER has (absence means nothing), so
 *  "in play" is what the peer names — its rows, the conversations its
 *  messages live in, its markers — plus what the rows it names hang off:
 *  every local project (the merge contract: an old `proj:` marker that lost
 *  must keep losing), the conversations and wiki entries of a project it
 *  deletes (orphans must be read to be dropped and tombstoned), the local
 *  messages of those conversations (a deleted one takes its tree) and
 *  the local revisions of those entries (they are trimmed, or they go).
 *  Everything else stays out: an entity never read is never deleted. */
async function readLocal(peer: SyncState): Promise<SyncState> {
  // Both are small and unindexed-by-content: all projects (a handful) and
  // all markers (a key + a ts each).
  const projects = await db.projects.toArray()
  const tombstones: Record<string, number> = {}
  for (const t of await db.tombstones.toArray()) tombstones[t.key] = t.ts

  // The shared settings are read like the rows: a write made during the
  // session enters the merge and survives instead of being clobbered.
  const shared = (await db.kv.get('shared'))?.value as SharedSettings | undefined
  const convIds = new Set<string>()
  const wikiIds = new Set<string>()
  const deadProjects = new Set<string>()
  for (const key of Object.keys(peer.tombstones)) {
    if (key.startsWith('conv:')) convIds.add(key.slice(5))
    else if (key.startsWith('wiki:')) wikiIds.add(key.slice(5))
    else if (key.startsWith('proj:')) deadProjects.add(key.slice(5))
  }
  for (const c of peer.conversations) convIds.add(c.id)
  for (const m of peer.messages) convIds.add(m.conversationId)
  for (const w of peer.wiki) wikiIds.add(w.id)

  const localConversations = await db.conversations.where('id').anyOf([...convIds]).toArray()
  const localWiki = await db.wiki.where('id').anyOf([...wikiIds]).toArray()
  if (deadProjects.size) {
    // A conversation or entry can answer both queries (the peer named it
    // AND its project dies): the merge keys rows by id, so the duplicate
    // changes nothing — the reads stay indexed either way.
    for (const c of await db.conversations.where('projectId').anyOf([...deadProjects]).toArray()) {
      convIds.add(c.id)
      localConversations.push(c)
    }
    for (const w of await db.wiki.where('namespace').anyOf([...deadProjects]).toArray()) {
      wikiIds.add(w.id)
      localWiki.push(w)
    }
  }

  // Indexed reads only: `conversationId` and `entryId` are both indexes.
  const messages = await db.messages.where('conversationId').anyOf([...convIds]).toArray()
  const entryIds = [...new Set([...wikiIds, ...localWiki.map((w) => w.id)])]
  const wikiRevisions = await db.wikiRevisions.where('entryId').anyOf(entryIds).toArray()

  return { projects, conversations: localConversations, messages, wiki: localWiki, wikiRevisions, tombstones, settings: shared }
}

/** The message delete key is `${conversationId}|${mid}`. Split on the FIRST
 *  '|': both halves are UUIDs today, so the choice cannot matter — but a
 *  '|' inside an id could only come from a conversation id, and keeping the
 *  mid whole is the half that addresses the row. */
const splitMsgKey = (key: string): [string, string] => {
  const i = key.indexOf('|')
  return [key.slice(0, i), key.slice(i + 1)]
}

/**
 * Merge a peer's state into this device and write it, in one transaction.
 *
 * Returns the changeset and the report so the caller (The store
 * refresh, the status line) can act on what landed.
 */
export async function applyV2(
  peer: SyncState,
  opts: MergeOptions,
): Promise<{ changeset: Changeset; report: MergeReport }> {
  const applied = await db.transaction(
    'rw',
    // kv too: the shared settings and this device's own settings belong to
    // the same rollback unit as the rows.
    [db.projects, db.conversations, db.messages, db.wiki, db.wikiRevisions, db.tombstones, db.kv],
    async () => {
      const { changeset: cs, report } = merge(await readLocal(peer), peer, opts)
      const markerRows = Object.entries(cs.tombstones).map(([key, ts]) => ({ key, ts }))
      await Promise.all([
        // Upserts: bulkPut by primary key. Messages are the exception —
        // they arrive without `seq` and are added, never replaced.
        db.projects.bulkPut(cs.projects),
        db.conversations.bulkPut(cs.conversations),
        db.messages.bulkAdd(cs.messages),
        db.wiki.bulkPut(cs.wiki),
        db.wikiRevisions.bulkPut(cs.wikiRevisions),
        db.tombstones.bulkPut(markerRows),
        db.projects.bulkDelete(cs.deletes.projects),
        db.conversations.bulkDelete(cs.deletes.conversations),
        db.wiki.bulkDelete(cs.deletes.wiki),
        db.wikiRevisions.bulkDelete(cs.deletes.wikiRevisions),
        // Messages by the sync identity index, `[conversationId+mid]`.
        ...cs.deletes.messages.map((key) => {
          const [conversationId, mid] = splitMsgKey(key)
          return db.messages.where('[conversationId+mid]').equals([conversationId, mid]).delete()
        }),
      ])
      // The shared settings: kv "shared" takes the merge, and kv "app" takes
      // ONLY its fields — this device's chosen address, its web search
      // consents, onboarding and "don't ask again" are its own.
      if (cs.settings) {
        await db.kv.put({ key: 'shared', value: cs.settings })
        // A device that never saved its settings has no row to patch: its
        // store starts from the defaults, and its first save shares them.
        const app = (await db.kv.get('app'))?.value as Settings | undefined
        if (app) await db.kv.put({ key: 'app', value: settingsFromShared(app, cs.settings) })
      }
      return { changeset: cs, report }
    },
  )
  // After the commit, and fenced: the data is already safe, so a store that
  // throws here must not read as a failed apply.
  try {
    await refreshAfterSync(applied.changeset)
  } catch (err) {
    console.error('[clea] sync applied, store refresh failed:', err)
  }
  return applied
}
