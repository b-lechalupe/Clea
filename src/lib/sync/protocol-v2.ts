// Cross-device sync V2 — the session protocol and its codec.
// Two devices, one session, both sides at once: there is no
// authoritative side, each merges what the other sent.
//
// The six frames, in this order, over an in-order channel:
//
//   hello   ->  {v: 2, deviceId, deviceName?, proof?, root, kinds}   PLAIN
//   hello   <-  refuse HERE — a peer that is not v2, this same device,
//               a failed proof — before any other frame leaves
//   buckets ->  the 64 bucket digests of the kinds that differ        frame
//   buckets <-
//   heads   ->  the heads {id, rev, d} of the DIFFERING buckets only  frame
//   heads   <-
//   mids    ->  per conversation whose head differs: [mid, parentMid] frame
//   mids    <-
//   rows    ->  what the peer lacks: the rows of its differing heads, plus
//               the messages its own mid list says it is missing      frame
//   rows    <-
//   done    ->  my side is over
//   done    <-  resolve — and only then does the caller apply
//
// The fast path: equal `root` → both sides send `done` and nothing else. A
// few hundred bytes, nothing read beyond the digests, nothing written. `hello`
// carries ONE digest per kind on purpose: the 64 buckets of all six kinds
// would be ~24 KB, and the point of the kinds is that only the differing ones
// pay for their 64 digests (then only the differing buckets their heads), so
// one new message costs a few KB however large the workspace grows.
//
// Both sides KEEP the peer's bucket digests: they gate every frame after.
// An entity absent from a heads frame is not missing — it is in a bucket that
// agrees, so the peer holds it exactly. Only entities in a differing bucket
// (and whose head the peer does not hold identically) ever travel; without
// that gate, one new message would drag the whole workspace along.
//
// Why `hello` is plain: it is the frame a peer that cannot go further must
// still be answered on — wrong version, wrong device, failed proof — and a
// refusal has to stay readable while no codec has been agreed on. It is also
// a few hundred bytes, where gzip's header and dictionary cost more than they
// save. Everything after it rides the codec as `{type:'frame', z}`. No length
// prefix: the WebRTC adapter already chunks anything over 32 KiB (webrtc.ts).
//
// Gating: this module WRITES NOTHING. It resolves with what the peer sent
// (`peer`, a SyncState whose parts stay empty where nothing travelled) only
// once BOTH done frames have arrived; a channel that dies before then rejects
// and the caller applies nothing. Caps: 32 MB of decoded JSON and 200 000
// rows per session — over either, the session rejects ("session too large").

import {
  KINDS,
  bucketDigests,
  bucketOf,
  conversationHead,
  projectHead,
  revisionHead,
  rootDigest,
  settingsHead,
  sha,
  tombstoneHead,
  wikiHead,
  type Head,
  type Kind,
} from './digest.ts'
import { hasVectors, type SyncState } from './merge-v2.ts'
import type { WikiRow } from '../db.ts'

// ---- the channel ----

export interface HelloV2 {
  type: 'hello'
  /** Wire version: a peer without 2 is an older Clea. */
  v: 2
  deviceId: string
  deviceName?: string
  /** Pairing proof (pairing.ts) — opaque to the protocol. */
  proof?: string
  /** Digest of the whole workspace: equal = nothing to do. */
  root: string
  /** One digest per kind, so only the differing kinds send their buckets. */
  kinds: Record<Kind, string>
}
export interface FrameV2 {
  type: 'frame'
  z: string
}
export interface DoneV2 {
  type: 'done'
}
export type WireMessage = HelloV2 | FrameV2 | DoneV2

/** In-order message transport between two peers. */
export interface SyncChannel {
  send(msg: WireMessage): void
  onMessage(handler: (msg: WireMessage) => void): void
  /** Optional: a transport failure (send error, channel closed) so the
   *  session rejects at once instead of waiting out the caller's timeout. */
  onError?: (handler: (err: Error) => void) => void
  /** Transport identity for the pairing proof (DTLS fingerprints, sorted). */
  binding?: string
  close(): void
}

// ---- the codec ----

/** Compression of the frames after the hello. */
export interface Codec {
  encode(obj: unknown): Promise<string>
  decode(z: string): Promise<unknown>
}

/** JSON text: the tests, and a channel that is already the bottleneck. */
export const identityCodec: Codec = {
  encode: async (obj) => JSON.stringify(obj),
  decode: async (z) => JSON.parse(z),
}

const CHUNK = 0x8000

/** base64 by hand: the browser has no Buffer (and this stays pure TS). */
const toB64 = (bytes: Uint8Array): string => {
  let s = ''
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...Array.from(bytes.subarray(i, i + CHUNK)))
  return btoa(s)
}

const fromB64 = (z: string): Uint8Array => {
  const s = atob(z)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

const readAll = async (rs: ReadableStream): Promise<Uint8Array> => {
  const reader = rs.getReader()
  const parts: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** Run bytes through either stream. lib.dom types the writable as
 *  `WritableStream<BufferSource>`, while pipeThrough wants a matched pair —
 *  hence the one cast, which is what both streams are at runtime. */
const through = async (bytes: Uint8Array, t: { readable: ReadableStream; writable: WritableStream }): Promise<Uint8Array> => {
  const src = new ReadableStream<Uint8Array>({ start: (c) => { c.enqueue(bytes); c.close() } })
  return readAll(src.pipeThrough(t as unknown as ReadableWritablePair<Uint8Array, Uint8Array>))
}

/** gzip + base64 — CompressionStream exists in every browser and in node ≥ 18. */
export const gzipCodec: Codec = {
  encode: async (obj) => toB64(await through(new TextEncoder().encode(JSON.stringify(obj)), new CompressionStream('gzip'))),
  decode: async (z) => JSON.parse(new TextDecoder().decode(await through(fromB64(z), new DecompressionStream('gzip')))),
}

// ---- what the digests of one workspace cost, once per session ----

/** A wiki row on the wire: `vs` is one base64 little-endian Float32 string
 *  per vector, instead of an array of JSON digits. */
type WireEmbedding = WikiRow['embedding'] | { model: string; vs: string[] }
type WireWikiRow = Omit<WikiRow, 'embedding'> & { embedding?: WireEmbedding }
type WireRows = Omit<SyncState, 'wiki'> & { wiki: WireWikiRow[] }

const encodeVectors = (vectors: number[][]): string[] =>
  vectors.map((v) => toB64(new Uint8Array(new Float32Array(v).buffer)))

const decodeVectors = (vs: unknown): number[][] => {
  if (!Array.isArray(vs)) throw new Error('sync refused: malformed vectors')
  return vs.map((b64) => {
    const bytes = typeof b64 === 'string' ? fromB64(b64) : null
    if (!bytes?.length || bytes.length % 4) throw new Error('sync refused: malformed vectors')
    return Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4))
  })
}

/** Only on the wire: SyncState and Dexie keep plain number[][]. A row with
 *  no usable vectors (previous) travels as it is. */
const wireRows = (rows: SyncState): WireRows => ({
  ...rows,
  wiki: rows.wiki.map((w): WireWikiRow => (hasVectors(w)
    ? { ...w, embedding: { model: w.embedding.model, vs: encodeVectors(w.embedding.vectors) } }
    : w)),
})

const plainRows = (rows: WireRows): SyncState => ({
  ...rows,
  wiki: rows.wiki.map((w): WikiRow => {
    const e = w.embedding
    // Nothing encoded (a row with no vectors, previous): the row travels as it is.
    if (!e || !('vs' in e)) return w as WikiRow
    return { ...w, embedding: { model: e.model, vectors: decodeVectors(e.vs) } }
  }),
})

/** The four frames after the hello, inside the codec. */
type Frame =
  | { k: 'buckets'; kinds: Partial<Record<Kind, string[]>> }
  | { k: 'heads'; heads: Partial<Record<Kind, Head[]>> }
  | { k: 'mids'; mids: Record<string, [string, string | null][]> }
  | { k: 'rows'; rows: WireRows }

const emptyState = (): SyncState => ({ projects: [], conversations: [], messages: [], wiki: [], wikiRevisions: [], tombstones: {} })

const byId = (heads: Head[] | undefined): Map<string, Head> => new Map((heads ?? []).map((h) => [h.id, h]))

const same = (a: Head | undefined, b: Head | undefined): boolean => !!a && !!b && a.rev === b.rev && a.d === b.d

/** The rows whose head the peer lacks or holds differently — `heads` is
 *  index-aligned with `rows` (both come from the same scan of the state).
 *  `want` is the bucket gate: without it an entity ABSENT from the peer's
 *  heads frame (it simply agrees with mine) would look missing and travel
 *  again, which is what makes one new message cost the whole workspace. */
const missing = <T>(rows: T[], heads: Head[], theirs: Map<string, Head>, want: (id: string) => boolean): T[] =>
  rows.filter((_, i) => want(heads[i].id) && !same(heads[i], theirs.get(heads[i].id)))

const rowCount = (r: SyncState): number =>
  r.projects.length + r.conversations.length + r.messages.length + r.wiki.length +
  r.wikiRevisions.length + Object.keys(r.tombstones).length + (r.settings ? 1 : 0)

const push = <T>(into: T[], from: T[]): void => { for (const r of from) into.push(r) }

/** Everything the protocol needs from `local`, computed once. */
function localView(local: SyncState) {
  const byConv = new Map<string, SyncState['messages']>()
  for (const m of local.messages) {
    const list = byConv.get(m.conversationId)
    if (list) list.push(m)
    else byConv.set(m.conversationId, [m])
  }
  const heads: Record<Kind, Head[]> = {
    projects: local.projects.map(projectHead),
    // The message SET, so two devices reading different branches agree.
    conversations: local.conversations.map((c) =>
      conversationHead(c, (byConv.get(c.id) ?? []).map((m) => ({ mid: m.mid ?? '', parentMid: m.parentMid ?? null })))),
    wiki: local.wiki.map(wikiHead),
    wikiRevs: local.wikiRevisions.map(revisionHead),
    tombstones: Object.entries(local.tombstones).map(([key, ts]) => tombstoneHead(key, ts)),
    // One head over the whole shared store: it is a handful of fields, so
    // bucketing it would cost more than the settings do.
    settings: local.settings ? [settingsHead(local.settings)] : [],
  }
  const buckets = {} as Record<Kind, string[]>
  const kindDigests = {} as Record<Kind, string>
  for (const k of KINDS) {
    buckets[k] = bucketDigests(heads[k])
    kindDigests[k] = sha(buckets[k].join('')) // the one digest the hello carries
  }
  return { byConv, heads, buckets, kindDigests, root: rootDigest(buckets) }
}

export interface SessionOptions {
  /** This device's pairing proof for the peer. */
  proof?: string
  /** Authentication gate: the peer's hello must pass before any frame. */
  verifyProof?: (hello: HelloV2) => Promise<boolean>
  /** Frame compression (gzipCodec in the app, identityCodec in tests). */
  codec?: Codec
  caps?: Partial<typeof DEFAULT_CAPS>
}

export interface SessionResult {
  /** What the peer sent — the caller merges and applies it (apply-v2.ts). */
  peer: SyncState
  peerInfo: { deviceId: string; deviceName?: string }
  /** Wire characters sent / received and rows received. */
  stats: { bytesIn: number; bytesOut: number; items: number }
}

const DEFAULT_CAPS = { bytes: 32 * 1024 * 1024, items: 200_000 }

/**
 * Run one V2 session over an open channel. Both peers call it at once, each
 * with its FULL local state, its own channel and the same codec. Resolves with
 * what the peer sent; nothing is written here — the caller applies it after
 * the session resolved, which is what gates a write on both `done`.
 *
 * Rejects on an unpaired or unknown peer, a dead channel, a malformed frame,
 * or a session over the caps.
 */
export function runSessionV2(
  local: SyncState,
  channel: SyncChannel,
  self: { deviceId: string; deviceName?: string },
  opts: SessionOptions = {},
): Promise<SessionResult> {
  return new Promise<SessionResult>((resolve, reject) => {
    const codec = opts.codec ?? identityCodec
    const caps = { ...DEFAULT_CAPS, ...opts.caps }
    const view = localView(local)
    const peer = emptyState()
    const stats = { bytesIn: 0, bytesOut: 0, items: 0 }
    const mine = {
      projects: byId(view.heads.projects),
      conversations: byId(view.heads.conversations),
      wiki: byId(view.heads.wiki),
      wikiRevs: byId(view.heads.wikiRevs),
      tombstones: byId(view.heads.tombstones),
    }
    /** The peer's 64 digests per kind it sent, its heads, my mid lists. */
    let theirBuckets: Partial<Record<Kind, string[]>> = {}
    let theirHeads: Partial<Record<Kind, Head[]>> = {}
    let theirMids: Record<string, [string, string | null][]> = {}
    let myMids: Record<string, [string, string | null][]> = {}
    /** Does the peer's view of this entity's BUCKET differ from mine? A kind
     *  the peer never sent agrees with mine entirely, so nothing in it does.
     *  The entity itself may still be identical — a sibling changed. */
    const inOtherBucket = (kind: Kind, id: string): boolean => {
      const theirs = theirBuckets[kind]
      if (!theirs) return false
      const b = bucketOf(id)
      return theirs[b] !== view.buckets[kind][b]
    }
    const gate = (kind: Kind) => (id: string): boolean => inOtherBucket(kind, id)
    let decodedIn = 0 // the cap guards the DECODED size, a fraction of the wire
    let settled = false
    let greeted = false // the peer's hello passed the gate
    let doneSent = false
    let doneFromPeer = false
    let peerInfo: { deviceId: string; deviceName?: string } = { deviceId: '' }

    const fail = (err: Error): void => { if (!settled) { settled = true; reject(err) } }
    const send = (msg: WireMessage): void => { stats.bytesOut += JSON.stringify(msg).length; channel.send(msg) }
    const sendFrame = async (frame: Frame): Promise<void> => { send({ type: 'frame', z: await codec.encode(frame) }) }
    /** My side is over: say so, and resolve once the peer has too. */
    const finish = (): void => {
      if (!doneSent) { doneSent = true; send({ type: 'done' }) }
      if (!doneFromPeer || settled) return
      settled = true
      resolve({ peer, peerInfo, stats })
    }

    // ---- hello: the gate, then the fast path or the buckets ----
    const onHello = async (hello: HelloV2): Promise<void> => {
      if (hello.v !== 2) {
        fail(new Error(`sync refused: peer speaks v${String(hello.v)} — update both devices`))
        return
      }
      if (hello.deviceId === self.deviceId) {
        fail(new Error('sync refused: peer is this same device'))
        return
      }
      if (opts.verifyProof && !(await opts.verifyProof(hello))) {
        fail(new Error('sync refused: device not paired'))
        return
      }
      peerInfo = { deviceId: hello.deviceId, deviceName: hello.deviceName }
      greeted = true
      if (hello.root === view.root) return finish() // fast path: nothing to do
      const kinds: Partial<Record<Kind, string[]>> = {}
      for (const k of KINDS) if (hello.kinds?.[k] !== view.kindDigests[k]) kinds[k] = view.buckets[k]
      await sendFrame({ k: 'buckets', kinds })
    }

    // ---- buckets: which of MY buckets differ is my call ----
    const onBuckets = async (kinds: Partial<Record<Kind, string[]>>): Promise<void> => {
      theirBuckets = kinds
      const heads: Partial<Record<Kind, Head[]>> = {}
      for (const k of Object.keys(kinds) as Kind[]) {
        const theirs = kinds[k]
        if (!theirs) continue
        const bucket = view.buckets[k]
        const diff = view.heads[k].filter((h) => theirs[bucketOf(h.id)] !== bucket[bucketOf(h.id)])
        if (diff.length) heads[k] = diff
      }
      // Always sent, even empty: the peer waits for it before its mids.
      await sendFrame({ k: 'heads', heads })
    }

    // ---- heads: advertise the mids of every conversation that differs ----
    const onHeads = async (heads: Partial<Record<Kind, Head[]>>): Promise<void> => {
      theirHeads = heads
      const theirConv = byId(heads.conversations ?? [])
      myMids = {}
      for (const id of new Set([...local.conversations.map((c) => c.id), ...theirConv.keys()])) {
        if (!inOtherBucket('conversations', id) || same(mine.conversations.get(id), theirConv.get(id))) continue
        myMids[id] = (view.byConv.get(id) ?? []).map((m) => [m.mid ?? '', m.parentMid ?? null])
      }
      await sendFrame({ k: 'mids', mids: myMids })
    }

    // ---- mids: now the rows the peer lacks can be known ----
    const onMids = async (mids: Record<string, [string, string | null][]>): Promise<void> => {
      theirMids = mids
      const rows = emptyState()
      rows.projects = missing(local.projects, view.heads.projects, byId(theirHeads.projects), gate('projects'))
      rows.conversations = missing(local.conversations, view.heads.conversations, byId(theirHeads.conversations), gate('conversations'))
      rows.wiki = missing(local.wiki, view.heads.wiki, byId(theirHeads.wiki), gate('wiki'))
      rows.wikiRevisions = missing(local.wikiRevisions, view.heads.wikiRevs, byId(theirHeads.wikiRevs), gate('wikiRevs'))
      // The shared settings: the peer's one head against mine. Sent only
      // when the `settings` kind differs (its buckets) and the peer holds a
      // different store — an equal one, or none at all from a peer that
      // never wrote one and holds none, costs nothing.
      const theirSettings = theirHeads.settings?.[0]
      if (local.settings && inOtherBucket('settings', 'shared') && !same(theirSettings, view.heads.settings[0]))
        rows.settings = local.settings
      const theirTomb = byId(theirHeads.tombstones)
      for (const [key, ts] of Object.entries(local.tombstones)) {
        if (!inOtherBucket('tombstones', key)) continue
        const t = theirTomb.get(key)
        if (!t || t.rev < ts) rows.tombstones[key] = ts // max ts wins, so only send a newer one
      }
      // Messages are not in the heads (a conversation's head covers the SET):
      // the peer's mid list is its memory of what it holds.
      for (const id of Object.keys(myMids)) {
        const held = new Set((theirMids[id] ?? []).map((pair) => pair[0]))
        for (const m of view.byConv.get(id) ?? []) if (!held.has(m.mid ?? '')) rows.messages.push(m)
      }
      if (rowCount(rows)) await sendFrame({ k: 'rows', rows: wireRows(rows) }) // empty costs a frame
      finish()
    }

    const takeRows = (rows: SyncState): void => {
      stats.items += rowCount(rows)
      if (stats.items > caps.items) {
        fail(new Error('sync refused: session too large'))
        return
      }
      push(peer.projects, rows.projects)
      push(peer.conversations, rows.conversations)
      push(peer.messages, rows.messages)
      push(peer.wiki, rows.wiki)
      push(peer.wikiRevisions, rows.wikiRevisions)
      if (rows.settings) peer.settings = rows.settings
      Object.assign(peer.tombstones, rows.tombstones)
    }

    // ---- one frame in, whatever the codec ----
    const onFrame = async (z: string): Promise<void> => {
      let obj: unknown
      try {
        obj = await codec.decode(z)
      } catch {
        throw new Error('sync refused: unreadable frame')
      }
      decodedIn += JSON.stringify(obj).length
      if (decodedIn > caps.bytes) throw new Error('sync refused: session too large')
      const frame = obj as Frame
      if (!frame || !['buckets', 'heads', 'mids', 'rows'].includes(frame.k as string)) {
        throw new Error('sync refused: malformed frame')
      }
      if (frame.k === 'buckets') return onBuckets(frame.kinds ?? {})
      if (frame.k === 'heads') return onHeads(frame.heads ?? {})
      if (frame.k === 'mids') return onMids(frame.mids ?? {})
      return takeRows(plainRows(frame.rows ?? emptyState()))
    }

    const handle = async (msg: WireMessage): Promise<void> => {
      try {
        if (settled) return
        stats.bytesIn += msg.type === 'frame' ? msg.z.length : JSON.stringify(msg).length
        if (msg.type === 'hello') {
          if (!greeted) await onHello(msg)
        } else if (!greeted) {
          return // nothing but a verified hello is understood
        } else if (msg.type === 'frame') {
          await onFrame(msg.z)
        } else {
          doneFromPeer = true
          finish()
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    }

    // Frames are decoded asynchronously: keep them in order, or `done` could
    // overtake the rows it is the promise of.
    let busy: Promise<void> = Promise.resolve()
    channel.onMessage((msg) => { busy = busy.then(() => handle(msg)) })
    channel.onError?.((err) => fail(new Error(
      `${err.message} (hello: ${greeted ? 'yes' : 'no'}, done: ${doneSent ? 'sent' : 'no'})`,
    )))

    send({
      type: 'hello',
      v: 2,
      deviceId: self.deviceId,
      ...(self.deviceName ? { deviceName: self.deviceName } : {}),
      ...(opts.proof ? { proof: opts.proof } : {}),
      root: view.root,
      kinds: view.kindDigests,
    })
  })
}

/**
 * In-memory SyncChannel pair for tests. Like a real network it BUFFERS: a
 * message sent before the peer registers its handler is queued and delivered
 * on registration. Deliveries are async (microtask), so both sides can send
 * before they receive.
 */
export function createLoopbackPair(): [SyncChannel, SyncChannel] {
  const queues: WireMessage[][] = [[], []]
  const handlers: Array<((m: WireMessage) => void) | null> = [null, null]
  const deliver = (i: number): void => {
    const h = handlers[i]
    if (!h) return
    while (queues[i].length > 0) h(queues[i].shift()!)
  }
  const channels: SyncChannel[] = [0, 1].map((i) => ({
    send(msg) {
      const peer = 1 - i
      queues[peer].push(msg)
      queueMicrotask(() => deliver(peer))
    },
    onMessage(handler) {
      handlers[i] = handler
      deliver(i)
    },
    close() {
      handlers[i] = null
    },
  }))
  return [channels[0], channels[1]]
}