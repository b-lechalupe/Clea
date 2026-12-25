// Cross-device sync V2 — the merge, pure.
//
// merge(local, peer, {now}) → { changeset, report }. `local` is what this
// device holds of the entities in play, `peer` what it received (tombstones
// are the FULL sets on both sides, and `local.projects` holds EVERY local
// project — they are few — so an old `proj:` tombstone that lost to a newer
// row keeps losing when that project is not in play). The changeset is what THIS device must
// write to hold the merged state — upserts, deletes, markers, never a
// snapshot: merging a state with itself writes nothing.
//
// The rules:
//   * mutable rows (project, conversation row, wiki entry) are
//     last-write-wins on `updatedAt` (project: `updatedAt ?? createdAt`),
//     and a conversation's identity (id, projectId, createdAt,
//     confidential) never comes from the peer;
//   * a TIE — the same version, different content — takes a deterministic
//     winner: the larger content digest, then the larger serialization.
//     The two devices run the same merge in OPPOSITE directions, so "keep
//     local" would leave each holding its own row and their digests would
//     differ for good;
//   * checkpoints are united by anchor (the same anchor compacted on both
//     devices keeps one deterministic text); messages are a pure union by
//     (conversationId, mid) — immutable, so there is nothing to adjudicate
//     — and the peer's `seq` is its own insertion order, never imported;
//   * a marker (`proj:` `conv:` `wiki:`) newer than the row's version
//     deletes it and cascades (a conversation's messages, an entry's
//     revisions); markers are united at max ts and never dropped; `root` is
//     never deleted;
//   * a session carries the entities IN PLAY only, so ABSENCE means nothing:
//     a project is deleted ONLY when its `proj:` marker wins — the marker
//     exists and no project row of the inputs is newer. (Reading "absent from
//     the merged set" as deleted would tombstone every conversation and wiki
//     entry of an unchanged project the moment one of them syncs.) An orphan
//     — a conversation or entry of a project deleted that way — is dropped
//     and tombstoned at THAT PROJECT's marker ts, whatever its own version;
//   * wiki revisions are united by id, then the newest 10 per entry by
//     (ts, id) — a total order, so every device keeps the same 10.
//
// Last-write-wins reads the devices' CLOCKS, which are not in step: on a
// mutable row a surprising winner is possible (a phone a minute ahead edits
// a note, its version wins). Both devices still compute the SAME result,
// so they converge; messages are immutable and immune to it.
//
// Pure: no Dexie, no store, no Date.now(), no random id — time comes from
// `opts` and nothing here mints one (V2 creates no row, mints no id).

import type { Checkpoint, ConversationRow, MessageRow, ProjectRow, WikiRevisionRow, WikiRow } from '../db.ts'
import { conversationHead, projectHead, settingsHead, wikiHead } from './digest.ts'
import { emptyShared, mergeShared, type SharedSettings } from './shared.ts'

/** The synced state of one device: its rows of the entities in play, and
 *  every marker it knows. */
export interface SyncState {
  projects: ProjectRow[]
  conversations: ConversationRow[]
  messages: MessageRow[]
  wiki: WikiRow[]
  wikiRevisions: WikiRevisionRow[]
  tombstones: Record<string, number>
  /** The shared settings (kv "shared"): one store for the whole
   *  workspace, merged field by field instead of row by row. Absent = this
   *  device never wrote one, which is NOT "empty" for the peer. */
  settings?: SharedSettings
}

/** What this device must write to hold the merged state. */
export interface Changeset {
  projects: ProjectRow[]
  conversations: ConversationRow[]
  /** `seq` stripped — it is the sender's insertion order, not the
   *  receiver's (the order the UI shows is the path). */
  messages: MessageRow[]
  wiki: WikiRow[]
  wikiRevisions: WikiRevisionRow[]
  deletes: {
    projects: string[]
    conversations: string[]
    /** `${conversationId}|${mid}` */
    messages: string[]
    wiki: string[]
    wikiRevisions: string[]
  }
  /** Only the markers this device does not hold yet, or holds older. */
  tombstones: Record<string, number>
  /** The merged shared settings, only when they differ from this device's. */
  settings?: SharedSettings
}

/** Injected to keep the merge pure. V2 mints no timestamp and no id, so
 *  `now` is carried for the caller and unused here. */
export interface MergeOptions {
  now: number
}

/** What the merge did: rows the changeset writes, per kind (sync status). */
export interface MergeReport {
  projects: number
  conversations: number
  messages: number
  wiki: number
  wikiRevisions: number
  tombstones: number
}

/** Revisions kept per entry — the same number lib/wiki.ts trims to
 *  (MAX_REVISIONS): a value import would drag Dexie into this pure
 *  module, so the constant is repeated. shortcut: two 10s to keep in step;
 *  lift MAX_REVISIONS into a module without Dexie when one appears. */
const KEEP_REVISIONS = 10

type Marker = 'proj' | 'conv' | 'wiki'
const marker = (kind: Marker, id: string): string => `${kind}:${id}`
const msgKey = (m: MessageRow): string => `${m.conversationId}|${m.mid}`

/** A row's merge key: its version, and a digest of what both sides must
 *  agree on (the content, never the identity nor the derived vectors). */
interface Key {
  rev: number
  d: string
}

/** The deterministic winner of two rows: larger version, then larger
 *  content digest, then larger serialization — a total order, so both
 *  devices pick the same row whatever direction they merge in. An exact
 *  tie (same content) keeps local, which changes nothing. */
function win<T>(local: T, peer: T, lk: Key, pk: Key): T {
  if (pk.rev !== lk.rev) return pk.rev > lk.rev ? peer : local
  if (pk.d !== lk.d) return pk.d > lk.d ? peer : local
  return JSON.stringify(peer) > JSON.stringify(local) ? peer : local
}

/** The peer's `seq` is its own insertion order; the receiver keeps its own. */
function withoutSeq(m: MessageRow): MessageRow {
  const { seq: _seq, ...rest } = m
  return rest as MessageRow
}

/** Canonical form of one checkpoint: what decides a same-anchor tie. */
const cpKey = (c: Checkpoint): string => JSON.stringify([c.text, c.atMid])

/** Checkpoints of two rows, united by anchor: the compressed region IS the
 *  root→anchor path, so branches sharing a prefix share theirs and a
 *  branch that never compacted keeps sending its full path. */
function unionCheckpoints(local: ConversationRow, peer: ConversationRow): Record<string, Checkpoint> {
  const a = local.checkpoints ?? {}
  const b = peer.checkpoints ?? {}
  const out: Record<string, Checkpoint> = {}
  for (const anchor of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const l: Checkpoint | undefined = a[anchor]
    const p: Checkpoint | undefined = b[anchor]
    out[anchor] = l === undefined ? p! : p === undefined ? l : cpKey(p) > cpKey(l) ? p : l
  }
  return out
}

const projectKey = (p: ProjectRow): Key => ({ rev: p.updatedAt ?? p.createdAt, d: projectHead(p).d })
const wikiKey = (w: WikiRow): Key => ({ rev: w.updatedAt, d: wikiHead(w).d })
/** A conversation ROW alone (no messages): exactly its mutable fields,
 *  canonically hashed — the same digest conversationHead sends on the wire
 *  with an empty message set. */
const convKey = (c: ConversationRow): Key => ({ rev: c.updatedAt, d: conversationHead(c, []).d })

/** A row's vectors are usable: one vector per chunk (an older row has
 *  none and is simply re-embedded). */
export const hasVectors = (w: WikiRow): w is WikiRow & { embedding: { model: string; vectors: number[][] } } =>
  Array.isArray(w.embedding?.vectors)

/** Do two rows carry the same synced content? The digest covers the fields
 *  both sides must agree on, plus the scalars it leaves out — and a wiki
 *  entry's vectors, which are derived but ARE what the other side lacks. */
const sameProject = (a: ProjectRow, b: ProjectRow): boolean =>
  a.createdAt === b.createdAt && a.updatedAt === b.updatedAt && projectHead(a).d === projectHead(b).d

const sameConversation = (a: ConversationRow, b: ConversationRow): boolean =>
  a.updatedAt === b.updatedAt &&
  a.projectId === b.projectId &&
  a.createdAt === b.createdAt &&
  a.confidential === b.confidential &&
  convKey(a).d === convKey(b).d

const vectorsOf = (w: WikiRow): string =>
  JSON.stringify(w.embedding ? [w.embedding.model, w.embedding.vectors ?? null] : null)

const sameWiki = (a: WikiRow, b: WikiRow): boolean =>
  a.updatedAt === b.updatedAt && a.createdAt === b.createdAt && a.source === b.source &&
  wikiHead(a).d === wikiHead(b).d && vectorsOf(a) === vectorsOf(b)

/** The winning row, and the vectors it may borrow: vectors are DERIVED from
 *  the text, so a winner not embedded yet takes the other side's when the
 *  text is the SAME (nothing to re-embed) — never across a text change,
 *  where they would describe another entry. A copy: inputs stay untouched. */
function mergeWikiRow(local: WikiRow, peer: WikiRow): WikiRow {
  const winner = win(local, peer, wikiKey(local), wikiKey(peer))
  const other = winner === local ? peer : local
  if (hasVectors(winner) || !hasVectors(other) || wikiKey(other).d !== wikiKey(winner).d) return winner
  return { ...winner, embedding: other.embedding }
}

/** The row of a conversation both sides hold: the winner's mutable fields,
 *  THIS device's identity, and the union of the checkpoints. The result can
 *  differ from both inputs (the union), which is why it is upserted. */
function mergeConversationRow(local: ConversationRow, peer: ConversationRow): ConversationRow {
  const row: ConversationRow = {
    ...win(local, peer, convKey(local), convKey(peer)),
    id: local.id,
    projectId: local.projectId,
    createdAt: local.createdAt,
    confidential: local.confidential,
  }
  const cps = unionCheckpoints(local, peer)
  // A conversation never compressed has no map at all: an empty union is no
  // checkpoint, and `{}` does not digest like nothing.
  if (Object.keys(cps).length) row.checkpoints = cps
  return row
}

/**
 * Merge two devices' states into the changeset each must apply.
 *
 * Deterministic and symmetric: merge(A,B) applied to A and merge(B,A)
 * applied to B leave both devices holding the same data.
 */
export function merge(
  local: SyncState,
  peer: SyncState,
  _opts: MergeOptions,
): { changeset: Changeset; report: MergeReport } {
  const cs: Changeset = {
    projects: [],
    conversations: [],
    messages: [],
    wiki: [],
    wikiRevisions: [],
    deletes: { projects: [], conversations: [], messages: [], wiki: [], wikiRevisions: [] },
    tombstones: {},
  }
  /** Markers the merge invents (orphans of a deleted project). */
  const invented: Record<string, number> = {}
  /** Union of the two devices' markers: the highest ts known for a key. */
  const unionTs = (key: string): number => Math.max(local.tombstones[key] ?? 0, peer.tombstones[key] ?? 0)
  /** What this device holds today — the changeset lists only the rest. */
  const held = {
    projects: new Set(local.projects.map((p) => p.id)),
    conversations: new Set(local.conversations.map((c) => c.id)),
    messages: new Set(local.messages.map(msgKey)),
    wiki: new Set(local.wiki.map((w) => w.id)),
    wikiRevisions: new Set(local.wikiRevisions.map((r) => r.id)),
  }

  // ---- projects: LWW, then the markers ----
  const projects = new Map<string, ProjectRow>()
  for (const p of local.projects) projects.set(p.id, p)
  for (const p of peer.projects) {
    const l = projects.get(p.id)
    projects.set(p.id, l ? win(l, p, projectKey(l), projectKey(p)) : p)
  }
  /** The version each input project row won with, snapshotted before the
   *  markers drop any of them. */
  const projectRev = new Map([...projects].map(([id, row]) => [id, projectKey(row).rev]))
  /** A project is deleted ONLY when its `proj:` marker wins: the marker
   *  exists and no project row of the inputs is newer. A project of neither
   *  input is merely not in play — not deleted, and everything of it lives
   *  on. `root` never is. */
  const projectDeleted = (id: string): boolean =>
    id !== 'root' && unionTs(marker('proj', id)) > (projectRev.get(id) ?? 0)
  // A marker newer than the row's last write deletes it, everywhere.
  for (const id of [...projects.keys()]) {
    if (!projectDeleted(id)) continue
    if (held.projects.has(id)) cs.deletes.projects.push(id)
    projects.delete(id)
  }
  const localProjects = new Map(local.projects.map((p) => [p.id, p]))
  for (const [id, row] of projects) {
    const l = localProjects.get(id)
    if (!l || !sameProject(l, row)) cs.projects.push(row)
  }

  // ---- conversations: LWW row, identity pinned, checkpoints united ----
  const conversations = new Map<string, ConversationRow>()
  for (const c of local.conversations) conversations.set(c.id, c)
  for (const c of peer.conversations) {
    const l = conversations.get(c.id)
    conversations.set(c.id, l ? mergeConversationRow(l, c) : c)
  }
  /** Dead ones, so their messages go with them (and are never imported). */
  const deadConversations = new Set<string>()
  for (const [id, row] of [...conversations]) {
    // An orphan: its project was DELETED (its marker won — a project absent
    // from the inputs is not gone). A conversation nobody can open is
    // dropped, and the marker stops it coming back on the next session.
    const orphan = projectDeleted(row.projectId)
    if (unionTs(marker('conv', id)) <= row.updatedAt && !orphan) continue
    if (held.conversations.has(id)) cs.deletes.conversations.push(id)
    deadConversations.add(id)
    // At the project marker's ts, so both devices invent the same one.
    if (orphan) invented[marker('conv', id)] = unionTs(marker('proj', row.projectId))
    conversations.delete(id)
  }
  const localConversations = new Map(local.conversations.map((c) => [c.id, c]))
  for (const [id, row] of conversations) {
    const l = localConversations.get(id)
    if (!l || !sameConversation(l, row)) cs.conversations.push(row)
  }

  // ---- wiki entries: LWW, markers, orphans of a deleted project ----
  const wiki = new Map<string, WikiRow>()
  for (const w of local.wiki) wiki.set(w.id, w)
  for (const w of peer.wiki) {
    const l = wiki.get(w.id)
    wiki.set(w.id, l ? mergeWikiRow(l, w) : w)
  }
  for (const [id, row] of [...wiki]) {
    const orphan = projectDeleted(row.namespace)
    if (unionTs(marker('wiki', id)) <= row.updatedAt && !orphan) continue
    if (held.wiki.has(id)) cs.deletes.wiki.push(id)
    if (orphan) invented[marker('wiki', id)] = unionTs(marker('proj', row.namespace))
    wiki.delete(id)
  }
  const localWiki = new Map(local.wiki.map((w) => [w.id, w]))
  for (const [id, row] of wiki) {
    const l = localWiki.get(id)
    if (!l || !sameWiki(l, row)) cs.wiki.push(row)
  }

  // ---- wiki revisions: union by id, then the newest KEEP_REVISIONS per
  // LIVE entry by (ts, id). Revisions of a deleted entry go with it.
  const revisions = new Map<string, WikiRevisionRow>()
  for (const r of local.wikiRevisions) revisions.set(r.id, r)
  for (const r of peer.wikiRevisions) if (!revisions.has(r.id)) revisions.set(r.id, r)
  const byEntry = new Map<string, WikiRevisionRow[]>()
  for (const r of revisions.values()) {
    if (!wiki.has(r.entryId)) continue
    const list = byEntry.get(r.entryId)
    if (list) list.push(r)
    else byEntry.set(r.entryId, [r])
  }
  const kept = new Set<string>()
  for (const list of byEntry.values()) {
    const ordered = [...list].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))
    for (const r of ordered.slice(-KEEP_REVISIONS)) kept.add(r.id)
  }
  for (const id of kept) if (!held.wikiRevisions.has(id)) cs.wikiRevisions.push(revisions.get(id)!)
  for (const id of held.wikiRevisions) if (!kept.has(id)) cs.deletes.wikiRevisions.push(id)

  // ---- messages: a pure union by (conversationId, mid) ----
  // Local rows stay as they are — only what this device lacks travels, and
  // never a message of a conversation this device just dropped (marker or
  // orphan): a deleted conversation takes its tree with it.
  for (const m of local.messages) {
    if (deadConversations.has(m.conversationId)) cs.deletes.messages.push(msgKey(m))
  }
  for (const m of peer.messages) {
    const key = msgKey(m)
    if (deadConversations.has(m.conversationId) || held.messages.has(key)) continue
    held.messages.add(key) // a peer sending one mid twice cannot duplicate it
    cs.messages.push(withoutSeq(m))
  }

  // ---- shared settings: the two stores converged, field by field ----
  // A device without them contributes nothing and takes nothing; one with
  // them writes the merge only when it is not what it already holds.
  if (local.settings || peer.settings) {
    const merged = mergeShared(local.settings ?? emptyShared(), peer.settings ?? emptyShared())
    const mine = settingsHead(local.settings)
    const theirs = settingsHead(merged)
    if (mine.rev !== theirs.rev || mine.d !== theirs.d) cs.settings = merged
  }

  // ---- markers: the union at max ts, plus the invented ones ----
  // Never dropped and never expired; only what this device lacks travels.
  for (const key of new Set([...Object.keys(local.tombstones), ...Object.keys(peer.tombstones), ...Object.keys(invented)])) {
    const ts = Math.max(invented[key] ?? 0, local.tombstones[key] ?? 0, peer.tombstones[key] ?? 0)
    if (ts > (local.tombstones[key] ?? 0)) cs.tombstones[key] = ts
  }

  return {
    changeset: cs,
    report: {
      projects: cs.projects.length,
      conversations: cs.conversations.length,
      messages: cs.messages.length,
      wiki: cs.wiki.length,
      wikiRevisions: cs.wikiRevisions.length,
      tombstones: Object.keys(cs.tombstones).length,
    },
  }
}