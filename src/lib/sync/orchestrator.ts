// Cross-device sync — orchestration & triggers.
//
// The resident service. While the app is open it:
//   * keeps this device's presence on the signaling relay (so peers can
//     find us);
//   * ANSWERS incoming sync calls from paired (or pending-QR) peers;
//   * auto-initiates toward paired peers that are PRESENT, on a timer.
//
// Initiator rule (no extra signaling needed): in each pair, the device
// with the LOWER id initiates. The other side only answers — so two
// devices that open at the same moment produce exactly one rendezvous.
// "Sync now" (manual, explicit user intent) skips the rule.
//
// Two manual syncs at once. Skipping the rule lets BOTH sides
// initiate, and an incoming call arriving mid-init used to be ignored
// ("a session with that peer is already running"): neither rendezvous could
// complete, both waited out the 20 s timeout and logged a failure each.
// One of the two must give way, on a rule both devices reach alone: when a
// call arrives from a peer we are initiating toward and our rendezvous is
// not connected yet, the LOWER id keeps its own session and ignores the
// call, and the HIGHER id gives its init up (no failure logged — it is not
// one) and answers. The in-flight bookkeeping is keyed by SESSION, because
// the abandoned init and the answer overlap for a moment and only the
// abandoned one may leave it.
//
// A device id a LIVE socket already owns (a second tab of the same
// device) is answered by the relay with a reason. It is surfaced here
// (`syncStatus.relayError`) and the reconnect is NOT retried: the id will
// not be free in five seconds, and a later "Sync now" tries again.
//
// The session itself: captureV2 → runSessionV2 → applyV2. Capture and apply
// are the two halves; the protocol only moves what differs and writes
// nothing itself.
//
// A device that applied and a peer that did not are only temporarily
// divergent: every merge is a union or a deterministic winner, so the next
// session — however late — converges them. Nothing here needs the peer to
// be online, and no session is ever "the one that fixes it".
//
// a failed rendezvous is a NON-EVENT: it is logged locally (the
// log later feeds the TURN decision) and nothing is shown — a sync
// that cannot happen now simply happens on the next opportunity. No
// error state, no retry storm.
//
// Servers (relay / STUN / TURN): the device's own Settings.sync,
// resolved by lib/sync/servers.ts and handed in through
// applySyncConfig() — off, managed (Clea's VPS) or self-hosted
// addresses. No localStorage overrides: the settings screen is the
// one place they are set.

import { reactive } from 'vue'
import { kvGet, kvSet, uid } from '../db'
import { captureV2 } from './capture-v2'
import { applyV2 } from './apply-v2'
import { createSignalClient, type SignalClient } from './signal'
import { openWebrtcChannel } from './webrtc'
import { gzipCodec, runSessionV2, type SyncChannel } from './protocol-v2'
import {
  getDeviceId, defaultDeviceName, proofSecretFor, makeProof, authenticateHello,
  getPairing, getPendingSecret, getPendingRoom, listPairings,
} from './pairing'
import { resolveSyncServers, type ResolvedSyncServers, type SyncSettings } from './servers'

const REACH_TIMEOUT_MS = 20_000 // rendezvous (ICE/SDP) must complete
const SESSION_TIMEOUT_MS = 60_000 // …and the exchange must finish
const ROSTER_WAIT_MS = 1_500 // first attempt: give peers a moment to appear
const TICK_MS = 12_000 // periodic attempts (late-joiners, base plugged in)
const RECENT_OK_MS = 60_000 // no immediate re-sync with a peer just synced
const RECONNECT_MS = 5_000 // after a dropped socket

/** UI state (single source for the settings screen). */
export const syncStatus = reactive({
  busy: false,
  lastSyncAt: null as number | null,
  /** relay socket currently open (diagnostics: failures stay quiet
   *  but the user must be able to SEE that the relay is unreachable). */
  connected: false,
  /** Why the relay refused us ('device-id-taken' — another live
   *  socket holds this device's id). null whenever the last connect was
   *  fine; the service does not retry on its own. */
  relayError: null as string | null,
  /** Device ids the relay shows around us right now (the paired rows' "Online",
   *  and the diagnostics). Empty while the socket is down. */
  roster: [] as string[],
})


export interface SyncLogEntry {
  ts: number
  peer: string
  role: 'init' | 'answer'
  outcome: 'ok' | 'fail'
  detail?: string
  ms: number
}

const LAST_KEY = 'sync.lastAt'
const LOG_KEY = 'sync.log'

export async function readSyncLog(): Promise<SyncLogEntry[]> {
  return (await kvGet<SyncLogEntry[]>(LOG_KEY)) ?? []
}

async function logOutcome(e: Omit<SyncLogEntry, 'ts'>): Promise<void> {
  const log = [...((await kvGet<SyncLogEntry[]>(LOG_KEY)) ?? []), { ts: Date.now(), ...e }]
  await kvSet(LOG_KEY, log.slice(-100)) // bounded: it feeds a decision, not a journal
}

/** `onTimeout` lets the caller cancel the work behind `p` — a timeout
 *  alone only abandons it (it keeps running in the background). */
function withTimeout<T>(p: Promise<T>, ms: number, label: string, onTimeout?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const h = setTimeout(() => {
      onTimeout?.()
      reject(new Error(`${label} timed out`))
    }, ms)
    p.then(
      (v) => { clearTimeout(h); resolve(v) },
      (e) => { clearTimeout(h); reject(e) },
    )
  })
}

/** The servers this device is currently configured with. Set by
 *  applySyncConfig() before startSyncService() runs; null until then
 *  (or after a stop), so a boot with no config does nothing. */
let resolved: ResolvedSyncServers | null = null
/** Bumped on every config change: a start that is still connecting
 *  when it lands is stale and must not keep the old relay. */
let generation = 0

/** Hand the device's Settings.sync to the service. A change restarts
 *  the resident service on the new relay (pairings, rooms and PSKs
 *  are untouched — the relay is only the meeting point); off stops
 *  it. Called on boot, on Save, and when a scanned QR adopts servers. */
export function applySyncConfig(settings: SyncSettings): void {
  const next = resolveSyncServers(settings)
  const changed = resolved === null || JSON.stringify(next) !== JSON.stringify(resolved)
  if (!changed) {
    // Same servers, but the service is down (a relay that was down,
    // a refused id): this is a fresh attempt, not a no-op — "Show a
    // code" must try again, not just re-save what is already stored.
    if (!client && !starting && next.mode !== 'off' && next.signalUrl) void startSyncService()
    return
  }
  resolved = next
  generation++
  if (next.mode === 'off' || !next.signalUrl) {
    if (client) stopSyncService()
    return // a start still connecting aborts itself on the stale generation
  }
  if (client) {
    stopSyncService()
    void startSyncService()
  } else if (!starting) {
    void startSyncService()
  }
  // While `starting`, the in-flight start sees the stale generation
  // and restarts itself on the new config (or stays down, on off).
}

/** Stop the resident service: close the socket, drop the timers.
 *  Setting client first makes the socket's onClose a no-op, so no
 *  reconnect is scheduled. */
function stopSyncService(): void {
  const c = client
  if (timer) clearInterval(timer)
  timer = undefined
  if (c) {
    client = null
    c.close()
    syncStatus.connected = false
    syncStatus.roster = []
  }
}

/**
 * the relay rooms THIS device sits in: one per pairing,
 * plus the pending QR's room — the base must already be in the new
 * room when the rover scans, or the first session could not start.
 * A device with no rooms is isolated: it sees and is seen by no one.
 */
async function currentRooms(): Promise<string[]> {
  const pairings = await listPairings()
  const pending = await getPendingRoom()
  return [...new Set([
    ...pairings.flatMap((p) => (p.room ? [p.room] : [])),
    ...(pending ? [pending] : []),
  ])]
}

/** TURN (field-measured: cross-NAT rendezvous fails without it).
 *  Credentials are SHORT-LIVED and minted by the relay (no long-lived
 *  password in the bundle; the relay mints per heartbeat, RFC 8489
 *  shared-secret). No relay, no mint, or an expiring credential
 *  (5 s skew margin) → STUN-only for this attempt; the next session
 *  gets a mint (quiet by design). The URLs come from the resolved
 *  config, one per transport. */
function turnConfig(): { turnUrls?: string[]; turnUsername?: string; turnCredential?: string } {
  const turnUrls = resolved?.turnUrls ?? []
  if (turnUrls.length === 0) return {}
  const minted = client?.turn()
  if (minted && minted.expires * 1000 > Date.now() + 5_000) {
    return { turnUrls, turnUsername: minted.username, turnCredential: minted.credential }
  }
  return {}
}


let client: SignalClient | null = null
let starting = false
let timer: ReturnType<typeof setInterval> | undefined
let lastRooms = ''
/** Peer -> the session ids running toward it. Keyed by SESSION: the
 *  init the higher-id device gives up and the answer it starts then overlap
 *  for a moment, and only the abandoned one may leave the bookkeeping. */
const inFlight = new Map<string, Set<string>>()
/** The rendezvous an INIT of ours is still waiting on, peer -> how to give
 *  it up. Registered before the call goes out and dropped the moment
 *  the channel is up: after that the peer's call is not a takeover. */
const pendingInit = new Map<string, () => void>()
const lastOk = new Map<string, number>()

function setBusy(): void {
  syncStatus.busy = inFlight.size > 0
}

/**
 * Start the resident service (idempotent). Called once on app boot.
 * Connect failures are quiet: the app simply syncs when it can.
 */
export async function startSyncService(): Promise<void> {
  if (client || starting || !resolved?.signalUrl) return
  starting = true
  const gen = generation
  const url = resolved.signalUrl
  let restart = false
  try {
    syncStatus.lastSyncAt = (await kvGet<number>(LAST_KEY)) ?? null
    if (gen !== generation) { restart = !!resolved?.signalUrl; return }
    const me = await getDeviceId()
    const rooms = await currentRooms()
    if (gen !== generation) { restart = !!resolved?.signalUrl; return }
    lastRooms = rooms.join('\u0000')
    const c = createSignalClient()
    // On timeout, close the attempt: a socket left CONNECTING would
    // still open later and announce this device in spite of Off.
    await withTimeout(c.connect(url, me, rooms), 5000, 'signaling connect', () => c.close())
    if (gen !== generation || resolved?.signalUrl !== url) {
      // Superseded while connecting (Off, or another relay): drop the
      // socket we just opened instead of keeping the old relay.
      c.close()
      restart = !!resolved?.signalUrl
      return
    }
    client = c
    syncStatus.connected = true
    syncStatus.relayError = null // a connect that got here was accepted
    // The relay refuses a device id another LIVE socket owns. Saying
    // why is the whole point — and retrying would be told again.
    let idTaken = false
    c.onError((reason) => {
      if (reason !== 'device-id-taken') return // 'peer-offline': a timeout covers it
      idTaken = true
      syncStatus.relayError = reason
      void logOutcome({
        peer: 'relay', role: 'init', outcome: 'fail', detail: reason, ms: 0,
      }).catch(() => undefined)
    })
    c.onIncoming((call) => void answerCall(call.from, call.sessionId))
    c.onRoster((ids) => { syncStatus.roster = ids })
    // A dropped socket (Wi-Fi switch, laptop sleep) makes us invisible;
    // reconnect rather than wait for the next app open.
    c.onClose(() => {
      if (client !== c) return
      client = null
      syncStatus.connected = false
      syncStatus.roster = [] // nobody is "around" through a dead socket
      if (timer) clearInterval(timer)
      // No reconnect loop against a refused id — the next startSyncService
      // or "Sync now" tries again.
      if (idTaken) return
      setTimeout(() => void startSyncService(), RECONNECT_MS)
    })
    setTimeout(() => void tick(), ROSTER_WAIT_MS)
    timer = setInterval(() => void tick(), TICK_MS)
  } catch (err) {
    if (gen !== generation) restart = !!resolved?.signalUrl
    else await logOutcome({
      peer: 'relay', role: 'init', outcome: 'fail',
      detail: String(err instanceof Error ? err.message : err), ms: 0,
    }).catch(() => undefined)
  } finally {
    starting = false
    if (restart && !client && resolved?.signalUrl) void startSyncService()
  }
}

/** Manual trigger ("Sync now"): attempt every present known peer,
 *  regardless of the initiator rule. Fire-and-forget per peer. */
export async function syncNow(): Promise<void> {
  if (!client) await startSyncService()
  if (!client) return
  const me = await getDeviceId()
  const pending = await getPendingSecret()
  for (const peer of client.roster()) {
    if (peer === me || inFlight.has(peer)) continue
    const known = (await getPairing(peer)) != null || pending
    if (!known) continue
    void runSession(peer, uid(), 'init')
  }
}

/** Auto trigger: the LOWER id of each present pair drives the sync. */
async function tick(): Promise<void> {
  const signal = client
  if (!signal) return
  // Pairings change at runtime (scan / first session / unpair): keep
  // our relay membership current so new rooms take effect within a tick.
  const rooms = await currentRooms()
  if (rooms.join('\u0000') !== lastRooms) {
    lastRooms = rooms.join('\u0000')
    signal.setRooms(rooms)
  }
  const me = await getDeviceId()
  const pending = await getPendingSecret()
  for (const peer of signal.roster()) {
    if (peer === me) continue
    const known = (await getPairing(peer)) != null || pending
    if (!known) continue // stranger with no pending QR: leave alone
    if (peer > me) continue // the peer (lower id) will initiate
    if (inFlight.has(peer)) continue
    const last = lastOk.get(peer)
    if (last != null && Date.now() - last < RECENT_OK_MS) continue
    void runSession(peer, uid(), 'init')
  }
}

/** Answer an incoming call: only from paired / pending-QR peers. */
async function answerCall(from: string, sessionId: string): Promise<void> {
  if ((await getPairing(from)) == null && (await getPendingSecret()) == null) return
  const me = await getDeviceId()
  const giveUp = pendingInit.get(from)
  if (giveUp) {
    // Both devices initiated at once. The LOWER id keeps its own
    // session (the auto path's rule) and ignores this call; the HIGHER one
    // abandons its init and answers, so exactly one rendezvous survives.
    if (from > me) return // the LOWER id keeps its own init
    giveUp()
  } else if (inFlight.has(from)) {
    return // a session with this peer is up or running
  }
  void runSession(from, sessionId, 'answer')
}

/** One sync session with `peer` (initiate or answer), end to end. */
async function runSession(peer: string, sessionId: string, role: 'init' | 'answer'): Promise<void> {
  const signal = client
  if (!signal) return
  const t0 = Date.now()
  let sessions = inFlight.get(peer)
  if (!sessions) inFlight.set(peer, sessions = new Set())
  sessions.add(sessionId)
  setBusy()
  let channel: SyncChannel | null = null
  // Abort on timeout: closes the half-open RTCPeerConnection instead of
  // leaking one per failed attempt. It is also reused to give an init up.
  // Created BEFORE the first await: the peer's call can land while the
  // capture runs, and it must find this session to be able to take it over.
  const reach = new AbortController()
  let abandoned = false
  const giveUp = () => { abandoned = true; reach.abort() }
  if (role === 'init') pendingInit.set(peer, giveUp)
  try {
    const me = await getDeviceId()
    const local = await captureV2()
    const psk = await proofSecretFor(peer)
    if (role === 'init') signal.call(peer, sessionId)
    channel = (await withTimeout(
      openWebrtcChannel({
        signal, peerDeviceId: peer, sessionId,
        role: role === 'init' ? 'offerer' : 'answerer',
        stunUrls: resolved?.stunUrls ?? [],
        ...turnConfig(),
        abort: reach.signal,
      }),
      REACH_TIMEOUT_MS, 'rendezvous', () => reach.abort(),
    ))
    if (pendingInit.get(peer) === giveUp) pendingInit.delete(peer) // connected
    // The proof is signed only now that the connection exists: it
    // is bound to this connection's DTLS fingerprints, so the relay cannot
    // run two separate DTLS sessions and read both snapshots.
    const binding = channel.binding ?? ''
    const proof = psk ? makeProof(psk, sessionId, me, peer, binding) : undefined
    const result = await withTimeout(
      runSessionV2(local, channel, { deviceId: me, deviceName: defaultDeviceName(me) }, {
        codec: gzipCodec,
        proof,
        verifyProof: (hello) => authenticateHello(me, sessionId, hello, binding),
      }),
      SESSION_TIMEOUT_MS, 'sync session',
    )
    // The apply re-merges the peer's rows against a fresh in-transaction
    // read (Writes made during the session must survive).
    await applyV2(result.peer, { now: Date.now() })
    syncStatus.lastSyncAt = Date.now()
    await kvSet(LAST_KEY, syncStatus.lastSyncAt)
    lastOk.set(peer, Date.now())
    await logOutcome({ peer, role, outcome: 'ok', ms: Date.now() - t0 })
  } catch (err) {
    // Quiet by design: logged, not shown. An init given up for the
    // peer's call is not a failure — the session that answers is logged once.
    if (abandoned) return
    await logOutcome({
      peer, role, outcome: 'fail',
      detail: String(err instanceof Error ? err.message : err), ms: Date.now() - t0,
    }).catch(() => undefined)
  } finally {
    channel?.close()
    if (pendingInit.get(peer) === giveUp) pendingInit.delete(peer)
    sessions.delete(sessionId)
    if (!sessions.size) inFlight.delete(peer)
    setBusy()
  }
}
