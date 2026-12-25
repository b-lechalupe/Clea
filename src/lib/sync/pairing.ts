// Cross-device sync — QR pairing & device identity (.
//
// How it works:
//   1. BASE: "Pair a device" generates a random 256-bit secret (PSK) and
//      a random ROOM id, and shows a QR encoding
//      { version, deviceId, name, psk, room }. The secret is kept PENDING
//      (one at a time — a new QR replaces the old one). The room scopes
//      relay presence to this PAIR only: the relay shares
//      rosters within rooms, so strangers on the relay never see each
//      other's device ids — a public release must not leak "who is
//      online" between users. The relay itself holds no room secrets.

//   2. ROVER: scans the QR and stores the pairing (peer id + secret).
//   3. FIRST SESSION: the rover proves knowledge of the PSK (an HMAC in
//      the session hello). The base verifies it against its pending
//      secret and registers the pairing — so after one session, BOTH
//      sides hold { peer, psk } and every later session requires proofs
//      from both sides. A device with no PSK can produce no proof and is
//      refused.
//
// the PSK is used for pairing/authentication ONLY: the content
// encryption is DTLS, done by WebRTC — nothing is home-rolled here
// beyond a standard HMAC-SHA256 over a fixed transcript.
//
// Device identity: a persistent random id (kv) + a display name derived
// from it ("Clea-XXXX"), so pairing needs zero user typing.

import { sha256 } from 'js-sha256'
import { db, uid, kvGet, kvSet } from '../db.ts'
import type { QrSyncConfig } from './servers'

/** QR payload version — v2 adds the relay `room` (privacy-scoped
 *  presence); v3 adds the base's sync servers (see servers.ts:
 *  qrSyncConfig / adoptQrSync). Older payloads are rejected (one
 *  re-scan, see parseQrPayload). */
const QR_VERSION = 3

export interface QrPayload {
  v: number
  deviceId: string
  name: string
  psk: string
  room: string
  /** The base's sync servers, adopted unconditionally on scan.
   *  Absent when the base is off (no QR is shown then anyway). */
  sync?: QrSyncConfig
}

/** This device's persistent identity (kv-backed, created on first use). */
export async function getDeviceId(): Promise<string> {
  let id = await kvGet<string>('device.id')
  if (!id) {
    id = uid()
    await kvSet('device.id', id)
  }
  return id
}

/** Display name: "Clea-XXXX" from the id's tail (no user input needed). */
export function defaultDeviceName(deviceId: string): string {
  return `Clea-${deviceId.replace(/-/g, '').slice(-4).toUpperCase()}`
}

/** A fresh 256-bit pairing secret, hex-encoded. */
export function newPairingSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** A fresh 128-bit relay room id, hex-encoded. */
export function newRoomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function makeQrPayload(
  deviceId: string, name: string, psk: string, room: string,
  sync?: QrSyncConfig,
): string {
  return JSON.stringify({ v: QR_VERSION, deviceId, name, psk, room, ...(sync ? { sync } : {}) } satisfies QrPayload)
}

/** Parse + validate a QR payload; null when it is not one of ours.
 *  v1 (no room) and v2 (no sync servers) are rejected: such
 *  pairings could not be room-scoped or server-configured. */
export function parseQrPayload(text: string): QrPayload | null {
  try {
    const obj = JSON.parse(text) as Partial<QrPayload>
    if (
      obj.v !== QR_VERSION ||
      typeof obj.deviceId !== 'string' ||
      typeof obj.name !== 'string' ||
      typeof obj.psk !== 'string' ||
      obj.psk.length < 32 ||
      typeof obj.room !== 'string' ||
      obj.room.length < 16 ||
      (obj.sync !== undefined && !isValidQrSync(obj.sync))
    ) {
      return null
    }
    return obj as QrPayload
  } catch {
    return null
  }
}

/** A QR sync block: managed carries only the mode; self carries the
 *  relay (required) and optional STUN/TURN strings. */
function isValidQrSync(sync: unknown): sync is QrSyncConfig {
  if (typeof sync !== 'object' || sync === null) return false
  const s = sync as Record<string, unknown>
  if (s.mode === 'managed') return true
  if (s.mode !== 'self') return false
  if (typeof s.relayUrl !== 'string' || !s.relayUrl) return false
  return ['stunUrl', 'turnUrl'].every((k) => s[k] === undefined || typeof s[k] === 'string')
}
/** Render a QR payload as a PNG data URL for the <img>. */
export async function renderQr(payload: string): Promise<string> {
  const { default: QRCode } = await import('qrcode')
  return QRCode.toDataURL(payload, { width: 280, margin: 1 })
}

/** Decode a camera frame (ImageData from a canvas). */
export async function decodeQrFrame(imageData: ImageData): Promise<QrPayload | null> {
  const { default: jsQR } = await import('jsqr')
  const res = jsQR(imageData.data, imageData.width, imageData.height)
  return res ? parseQrPayload(res.data) : null
}

// --- pending secret + room (the base side, before the rover scans) --------
// Stored as one object: the base must already sit in the NEW room when
// the rover scans, or the two devices would not see each other's presence
// and the first session (which registers the pairing) could never start.

const PENDING_KEY = 'pairing.pending'

/** A QR is a one-shot invitation, not a permanent credential:
 *  a photographed code must not pair a device weeks later. Ten minutes
 *  is comfortably enough to walk to the other device and scan.
 *  Closing the QR dialog deliberately does NOT clear it — the scanned
 *  device may not have connected yet, and the first session is what
 *  registers the pairing. The TTL bounds how long it stays open. */
const PENDING_TTL_MS = 10 * 60 * 1000

export interface PendingPairing {
  psk: string
  room: string
  createdAt: number
}

/** The pending pairing, or null when there is none or it has aged out.
 *  Everything that treats a pending QR as "known peer" goes through
 *  this, so expiry is enforced in one place. */
async function getPendingPairing(): Promise<PendingPairing | null> {
  const p = await kvGet<PendingPairing>(PENDING_KEY)
  if (!p) return null
  if (Date.now() - (p.createdAt ?? 0) > PENDING_TTL_MS) {
    await kvSet(PENDING_KEY, null)
    return null
  }
  return p
}

export async function setPendingSecret(psk: string, room: string): Promise<void> {
  await kvSet(PENDING_KEY, { psk, room, createdAt: Date.now() } satisfies PendingPairing)
}

export async function getPendingSecret(): Promise<string | null> {
  return (await getPendingPairing())?.psk ?? null
}

export async function getPendingRoom(): Promise<string | null> {
  return (await getPendingPairing())?.room ?? null
}

async function clearPendingSecret(): Promise<void> {
  await kvSet(PENDING_KEY, null)
}

// --- stored pairings ------------------------------------------------------

export async function savePairing(
  peerDeviceId: string, peerName: string, psk: string, room: string,
): Promise<void> {
  await db.pairings.put({ peerDeviceId, peerName, psk, room, pairedAt: Date.now() })
}

/** pairedAt is not indexed (single index per table): sort in JS. */
export async function listPairings() {
  const rows = await db.pairings.toArray()
  return rows.sort((x, y) => x.pairedAt - y.pairedAt)
}

export async function getPairing(peerDeviceId: string) {
  return db.pairings.get(peerDeviceId)
}

export async function removePairing(peerDeviceId: string): Promise<void> {
  await db.pairings.delete(peerDeviceId)
}

// --- session proofs ---------------------------------------------------------

/**
 * The hello proof: HMAC-SHA256 of a fixed transcript under the shared
 * secret. Identical computation on both sides:
 *   transcript = `${sessionId}|${sender}|${receiver}|${binding}`
 * The per-call sessionId (fresh uuid from the signaling layer) defeats
 * replay across sessions.
 *
 * `binding` is the pair of DTLS fingerprints of the connection the proof
 * travels on. Without it, the relay that carries the SDP could
 * answer each device with its own SDP — two separate DTLS connections —
 * forward the hellos, and read both snapshots: the proofs would still
 * check out because nothing tied them to the connection. Sorted, so both
 * sides compute the same string without knowing who offered. If the relay
 * swaps the remote SDP, the fingerprints differ, the transcript differs
 * and the proof fails: the session is refused (fails closed).
 */
export function makeProof(
  psk: string,
  sessionId: string,
  senderId: string,
  receiverId: string,
  binding: string = '',
): string {
  return sha256.hmac(psk, `${sessionId}|${senderId}|${receiverId}|${binding}`)
}

export function verifyProof(
  psk: string,
  sessionId: string,
  senderId: string,
  receiverId: string,
  proof: string | undefined,
  binding: string = '',
): boolean {
  // Plain equality, not constant-time: the comparison happens on-device
  // over a connection that is already DTLS-encrypted in practice, and a
  // timing side channel is not a threat model here.
  return proof === makeProof(psk, sessionId, senderId, receiverId, binding)
}

/**
 * Which secret to sign with for a session with `peerId`: the stored
 * pairing's, else the pending QR secret (the base's FIRST session with a
 * rover — the rover scanned exactly this QR, so the secrets match).
 */
export async function proofSecretFor(peerId: string): Promise<string | null> {
  const p = await getPairing(peerId)
  if (p) return p.psk
  return getPendingSecret()
}

/**
 * Verify an incoming hello (the session's authentication gate):
 *   1. paired with this device  -> the proof must check out;
 *   2. not paired, but the proof matches a PENDING QR secret -> register
 *      the pairing (this is how the base learns the rover) and accept;
 *   3. otherwise -> refuse.
 */
export async function authenticateHello(
  selfId: string,
  sessionId: string,
  peer: { deviceId: string; deviceName?: string; proof?: string },
  binding: string = '',
): Promise<boolean> {
  const existing = await getPairing(peer.deviceId)
  if (existing) {
    return verifyProof(existing.psk, sessionId, peer.deviceId, selfId, peer.proof, binding)
  }
  const pending = await getPendingPairing()
  if (pending && verifyProof(pending.psk, sessionId, peer.deviceId, selfId, peer.proof, binding)) {
    await savePairing(
      peer.deviceId, peer.deviceName ?? defaultDeviceName(peer.deviceId), pending.psk, pending.room,
    )
    await clearPendingSecret()
    return true
  }
  return false
}
