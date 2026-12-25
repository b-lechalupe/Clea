// Cross-device sync V2 — digests. Pure, no Dexie.
//
// A session starts by comparing one digest of the whole workspace: equal
// root = nothing to do. Otherwise the workspace is cut into 64 buckets per
// kind; only the differing buckets list their heads {id, rev, d}, where rev
// is the entity's version (updatedAt, ts) and d a digest of what both sides
// must agree on (a conversation's message SET, a wiki entry's TEXT — never
// its vectors). Everything here is deterministic: two devices that hold the
// same data compute the same digests whatever the object key order.
//
// Hashing is pure JS (js-sha256) on purpose: the phone reaching a peer over
// http://192.168.x.y is not a secure context, where the browser's Web
// Crypto API is unavailable (same trap as uid() in lib/db.ts).

import { sha256 } from 'js-sha256'
import type { ConversationRow, ProjectRow, WikiRevisionRow, WikiRow } from '../db'
import type { SharedSettings } from './shared.ts'

/** SHA-256, hex. */
export const sha = (text: string): string => sha256(text)

/** Buckets per kind: fine enough that one change costs one bucket, few
 *  enough that the digest list stays a few hundred bytes. */
export const BUCKET_COUNT = 64

/** What the 6 kinds of synced entities are called on the wire, in the fixed
 *  order rootDigest folds them in. */
export const KINDS = ['projects', 'conversations', 'wiki', 'wikiRevs', 'tombstones', 'settings'] as const
export type Kind = (typeof KINDS)[number]

/** One entity as the peer sees it: identity, version, content digest. */
export interface Head {
  id: string
  rev: number
  d: string
}

/** Canonical text of a value: object keys sorted, `undefined` fields left
 *  out (so absent and undefined digest alike), arrays in order. */
const canon = (v: unknown): string => {
  if (v === undefined) return 'null' // only reached inside an array
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
  if (v !== null && typeof v === 'object') {
    const rec = v as Record<string, unknown>
    const parts = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(rec[k])}`)
    return `{${parts.join(',')}}`
  }
  return JSON.stringify(v)
}

const digestOf = (fields: Record<string, unknown>): string => sha(canon(fields))

/** An entity's bucket — from its id, so both sides agree without a table. */
export const bucketOf = (id: string): number => parseInt(sha(id).slice(0, 8), 16) % BUCKET_COUNT

export const projectHead = (p: ProjectRow): Head => ({
  id: p.id,
  rev: p.updatedAt ?? p.createdAt,
  d: digestOf({ name: p.name, systemPrompt: p.systemPrompt, model: p.model }),
})

export const conversationHead = (c: ConversationRow, messages: { mid: string; parentMid: string | null }[]): Head => ({
  id: c.id,
  rev: c.updatedAt,
  // The message SET, sorted: two devices reading different branches agree.
  d: digestOf({
    title: c.title,
    model: c.model,
    projectId: c.projectId,
    lastPromptTokens: c.lastPromptTokens,
    lastCompletionTokens: c.lastCompletionTokens,
    checkpoints: c.checkpoints,
    messages: messages.map((m) => `${m.mid}|${JSON.stringify(m.parentMid)}`).sort(),
  }),
})

/** Text only: the vectors are derived and re-embeddable, never synced as text. */
export const wikiHead = (w: WikiRow): Head => ({
  id: w.id,
  rev: w.updatedAt,
  d: digestOf({ namespace: w.namespace, title: w.title, content: w.content, tags: w.tags, summary: w.summary }),
})

export const revisionHead = (r: WikiRevisionRow): Head => ({
  id: r.id,
  rev: r.ts,
  d: digestOf({ entryId: r.entryId, title: r.title, content: r.content }),
})

export const tombstoneHead = (key: string, ts: number): Head => ({ id: key, rev: ts, d: sha(String(ts)) })

/** The shared settings (kv "shared"): ONE head over the whole store. It is
 *  small, fixed and rarely written — 64 buckets would cost more than the
 *  settings — but it is a kind of its own, so two devices that differ only
 *  here still skip everything else (and two that agree keep the fast path). */
export const settingsHead = (s: SharedSettings | undefined): Head => ({
  id: 'shared',
  rev: s
    ? Math.max(
        0,
        ...Object.values(s.fields).map((f) => f?.ts ?? 0),
        ...Object.values(s.addresses ?? {}).flat().map((a) => a.ts),
      )
    : 0,
  d: digestOf({ fields: s?.fields ?? {}, addresses: s?.addresses ?? {} }),
})

/** The 64 digests of one kind: each bucket covers its heads sorted by id,
 *  one `id|rev|d` line each. An empty bucket digests the empty text. */
export const bucketDigests = (heads: Head[]): string[] => {
  const byBucket: Head[][] = Array.from({ length: BUCKET_COUNT }, () => [])
  for (const h of heads) byBucket[bucketOf(h.id)].push(h)
  return byBucket.map((bucket) =>
    sha(
      bucket
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((h) => `${h.id}|${h.rev}|${h.d}`)
        .join('\n'),
    ),
  )
}

/** The digest of a whole workspace: every kind, in KINDS order, each named
 *  so kinds cannot be swapped for each other. */
export const rootDigest = (byKind: Record<Kind, string[]>): string =>
  sha(KINDS.map((k) => `${k}|${(byKind[k] ?? []).join('')}`).join('\n'))
