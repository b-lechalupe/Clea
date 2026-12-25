// Clea sync — minimal stateless signaling relay.
//
// Exactly two jobs, no more:
//   1. presence  — "device <id> is around in room <r>" (TTL, refreshed
//      by the client)
//   2. signaling — pass WebRTC setup payloads (SDP offer/answer) between
//      two devices that agree to talk
//
// ROOMS are the privacy boundary. Each PAIRING has its own random room
// id (minted with the QR). A device tells the relay which rooms it sits
// in; the relay only shares rosters WITHIN a room, and only forwards
// call/signal between devices that share a room. Consequences:
//   * strangers on the relay NEVER see each other's device ids — a
//     public release must not leak "who is online" between users;
//   * a device with no rooms is fully isolated;
//   * the relay holds no pairing secrets and nothing persists beyond
//     the in-memory TTL map — restart resets the world. Even the relay
//     operator only sees "devices share room R", never who they are.
//
// Sync data NEVER transits this server.
//
// Limits: a deviceId belongs to the first socket that registers
// it, and a socket registers exactly ONE deviceId. Payloads, rooms,
// rate, sockets per IP and Origin are capped/checked. If the app is
// served from a host OTHER than this relay, set
// SIGNAL_ALLOWED_ORIGINS=https://app.example.com (comma separated).
//
// A socket claiming an id a LIVE socket already owns is told why —
// one `{type:'error', reason:'device-id-taken'}` — and closed. Silently
// ignoring it left that device looking connected while it reached nobody
// (a second tab of the same device); the owner is never touched, so the
// takeover guarantee stands.
//
// In production the relay sits behind the app's reverse proxy, so
// req.socket.remoteAddress is the PROXY for every user and the per-IP
// socket cap would cap the whole relay. Behind an EXPLICIT opt-in,
// SIGNAL_TRUST_PROXY=1, the client address is read from X-Real-IP or the
// last hop of X-Forwarded-For (set by YOUR proxy). Without the flag the
// headers are never read, or anyone could pick their own IP.
//
// Run: node tools/signal/index.mjs [port]   (default 8790)

import { WebSocketServer } from 'ws'
import { createHmac } from 'node:crypto'

const PORT = Number(process.argv[2] ?? 8790)
// Clients refresh well before this; the env override exists so the
// expiry path can be tested without a 30 s wait.
const PRESENCE_TTL = Number(process.env.SIGNAL_PRESENCE_TTL ?? 30_000)

// Limits: a public relay must not be a free DoS surface.
const MAX_MSG_BYTES = 256 * 1024 // SDP/answer payloads are far below this
const MAX_ROOMS = 16            // a device is in a handful of pairings
const MAX_MSGS_PER_SEC = 20     // heartbeats are ~1 per 10 s
const MAX_DEVICES = 2000
const MAX_SOCKETS_PER_IP = 16   // one socket = one device, so this is also
                                // how many devices one machine can hold
// The app and its relay are one deployment, so a browser Origin whose
// host is this host is fine. Empty list = that rule only.
const ALLOWED_ORIGINS = (process.env.SIGNAL_ALLOWED_ORIGINS ?? '').split(',').filter(Boolean)

// TURN REST credentials: minted for connected sockets. RFC 8489
// time-based auth: username = expiry epoch, credential = base64(HMAC-
// SHA1(secret, username)). coturn checks only the HMAC + expiry — the
// TTL is decided HERE (short on purpose), and the secret never leaves
// this host. Without TURN_AUTH_SECRET the relay mints nothing and
// clients run STUN-only (dev/LAN).
const TURN_SECRET = process.env.TURN_AUTH_SECRET
const TURN_TTL_S = 300 // clients re-mint on every presence heartbeat (~10 s)
// The credential is minted ONLY for rooms where this device has at
// least one peer present — a lone stranger can no longer farm TURN time
// by inventing rooms. The rest of the bar is on the coturn side (not in
// this repo): user-quota / total-quota / max-bps caps and denied-peer-ip
// for private ranges.
function mintTurn() {
  if (!TURN_SECRET) return null
  const username = String(Math.floor(Date.now() / 1000) + TURN_TTL_S)
  return {
    username,
    credential: createHmac('sha1', TURN_SECRET).update(username).digest('base64'),
    expires: Number(username),
  }
}

const TRUST_PROXY = process.env.SIGNAL_TRUST_PROXY === '1'

/** Client address for the per-IP socket cap: the proxy-provided
 *  headers only behind the explicit opt-in, never by default. */
function clientIp(req) {
  if (TRUST_PROXY) {
    const xri = req.headers['x-real-ip']
    if (typeof xri === 'string' && xri.trim()) return xri.trim()
    const xff = req.headers['x-forwarded-for']
    if (typeof xff === 'string') {
      const hops = xff.split(',').map((s) => s.trim()).filter(Boolean)
      if (hops.length) return hops.at(-1) // last hop = closest to the proxy
    }
  }
  return req.socket.remoteAddress ?? 'unknown'
}

// Cap the payload AT the socket, not after the whole 100 MiB default
// buffer has already been read into memory.
const wss = new WebSocketServer({ port: PORT, maxPayload: MAX_MSG_BYTES })
const devices = new Map() // deviceId -> { ws, expires, rooms: Set<string> }
// room -> Set<deviceId>. A roster is read from this index instead of
// scanning every device for every room: a socket changing rooms on every
// message used to make the relay do devices x rooms x devices work 20
// times a second.
const roomDevices = new Map()
// ip -> open sockets (one machine must not hold the relay hostage).
const socketsByIp = new Map()

const send = (ws, obj) => {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj))
}

/** Remove a device from the registry and from the room index; returns its rooms. */
function dropDevice(deviceId) {
  const d = devices.get(deviceId)
  if (!d) return new Set()
  devices.delete(deviceId)
  for (const room of d.rooms) {
    const set = roomDevices.get(room)
    if (set) {
      set.delete(deviceId)
      if (!set.size) roomDevices.delete(room)
    }
  }
  return d.rooms
}

const roomMembers = (room) => [...(roomDevices.get(room) ?? [])]

/** Roster of the given rooms only, to the members of each of those rooms. */
function broadcastRooms(rooms) {
  for (const room of rooms) {
    const members = roomMembers(room)
    const msg = JSON.stringify({ type: 'presence', room, devices: members })
    for (const id of members) {
      const d = devices.get(id)
      if (d) send(d.ws, msg)
    }
  }
}

// Two devices may signal to each other only from a shared room.
const shareRoom = (a, b) => {
  const ra = devices.get(a)?.rooms
  const rb = devices.get(b)?.rooms
  if (!ra || !rb) return false
  for (const r of ra) if (rb.has(r)) return true
  return false
}

const sameRooms = (a, b) => a.size === b.size && [...a].every((r) => b.has(r))

// A deviceId belongs to the first socket that registered it. Another
// socket claiming the same id is ignored until the owner disconnects or
// its presence expires — otherwise anyone who learned a device id (a
// roster, a log, a photographed QR) could take over its calls or kick
// it out of its rooms.
// A device id is what the QR mints (uuid-ish) — anything else is
// either a bug or an attacker. Rooms must be an array of short strings:
// a bare string would silently become a set of single characters.
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const MAX_ROOM_LEN = 64

function validRooms(rooms) {
  return rooms === undefined ||
    (Array.isArray(rooms) && rooms.length <= MAX_ROOMS &&
      rooms.every((r) => typeof r === 'string' && r.length <= MAX_ROOM_LEN))
}

function claimable(deviceId, ws) {
  if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) return false
  const owner = devices.get(deviceId)
  return !owner || owner.ws === ws || owner.expires < Date.now()
}

/** Is this id held by ANOTHER socket whose presence is still live?
 *  (An expired owner is claimable, and a malformed id is a
 *  rejection, not a takeover.) */
function takenByOther(deviceId, ws) {
  const owner = devices.get(deviceId)
  return !!owner && owner.ws !== ws && owner.expires >= Date.now()
}

const renew = (deviceId, ws, rooms) => {
  if (!claimable(deviceId, ws)) return false
  if (!validRooms(rooms)) return false
  const prev = devices.get(deviceId)
  // rooms === undefined (call/signal messages) keeps the existing set;
  // only presence messages change room membership.
  const next = rooms === undefined ? (prev?.rooms ?? new Set()) : new Set(rooms)
  const affected = new Set([...(prev?.rooms ?? []), ...next])
  for (const room of affected) roomDevices.get(room)?.delete(deviceId)
  for (const room of next) {
    let set = roomDevices.get(room)
    if (!set) roomDevices.set(room, set = new Set())
    set.add(deviceId)
  }
  devices.set(deviceId, { ws, expires: Date.now() + PRESENCE_TTL, rooms: next })
  // A device appeared, or a device MOVED between rooms: only rooms whose
  // membership changed need a fresh roster (otherwise members would learn of
  // a newcomer on their next heartbeat, ~10 s late).
  if (!prev || !sameRooms(prev.rooms, next)) broadcastRooms(affected)
  return true
}

function originOk(req) {
  const origin = req.headers.origin // no Origin header = not a browser
  if (!origin) return true // non-browser clients (tests, curl)
  if (ALLOWED_ORIGINS.length) return ALLOWED_ORIGINS.includes(origin)
  // Behind a reverse proxy that does not set `proxy_set_header Host`,
  // Host is the internal 127.0.0.1:8790 and every browser is refused (1008)
  // even though the app and the relay are one deployment. With the
  // SIGNAL_TRUST_PROXY opt-in the proxy's X-Forwarded-Host is the host the
  // browser actually used, so it counts too.
  const hosts = [req.headers.host]
  if (TRUST_PROXY) hosts.push(req.headers['x-forwarded-host'])
  try {
    const host = new URL(origin).hostname
    return hosts.some((h) => typeof h === 'string' && h.split(':')[0] === host)
  } catch {
    return false
  }
}

wss.on('connection', (ws, req) => {
  if (!originOk(req)) {
    ws.close(1008, 'origin not allowed')
    return
  }
  if (devices.size >= MAX_DEVICES) {
    ws.close(1013, 'relay full')
    return
  }
  const ip = clientIp(req)
  const open = socketsByIp.get(ip) ?? 0
  if (open >= MAX_SOCKETS_PER_IP) {
    ws.close(1013, 'too many sockets from this address')
    return
  }
  socketsByIp.set(ip, open + 1)
  // With maxPayload set, ws emits 'error' (WS_ERR_UNSUPPORTED_MESSAGE
  // LENGTH) and closes the socket itself. Without a listener that error
  // takes the whole relay down.
  ws.on('error', () => undefined)
  // This socket may claim ONE device id — the first it registers.
  let boundId = null
  // The refusal is sent once, whatever else this socket sends next.
  let refused = false
  // Token bucket, refilled every second.
  let budget = MAX_MSGS_PER_SEC
  const refill = setInterval(() => { budget = MAX_MSGS_PER_SEC }, 1000)
  ws.on('message', (buf) => {
    // Belt and braces: maxPayload rejects at the socket, but a client
    // could still sneak a big frame through a different path.
    if (buf.length > MAX_MSG_BYTES) {
      ws.close(1009, 'message too large')
      return
    }
    if (budget <= 0) return // silently drop the flood
    budget -= 1
    let m
    try {
      m = JSON.parse(buf.toString())
    } catch {
      return
    }
    if (process.env.SIGNAL_DEBUG) console.log('[msg]', new Date().toISOString().slice(11, 23), JSON.stringify({ ...m, payload: m.payload ? `<<${typeof m.payload.sdp ?? ''} ${String(m.payload.sdp ?? '').length}b>>` : m.payload }))
    if (boundId && m.deviceId !== boundId) return // one device per socket
    if (m.type === 'presence') {
      if (!renew(m.deviceId, ws, m.rooms)) {
        if (!refused && takenByOther(m.deviceId, ws)) {
          refused = true
          send(ws, { type: 'error', reason: 'device-id-taken' })
          ws.close(1008, 'device id taken')
        }
        return
      }
      boundId = m.deviceId
      // The freshest roster for every room this device sits in, plus a
      // fresh TURN mint (only when a peer is actually present) —
      // heartbeats keep the credential alive for free.
      const rooms = [...(devices.get(m.deviceId)?.rooms ?? [])]
      const turn = rooms.some((room) => roomMembers(room).length > 1) ? mintTurn() : null
      for (const room of rooms) {
        send(ws, {
          type: 'presence',
          room,
          devices: roomMembers(room),
          ...(turn ? { turn } : {}),
        })
      }
    } else if (m.type === 'call') {
      if (!renew(m.deviceId, ws)) return
      boundId = m.deviceId
      const target = devices.get(m.to)
      if (target && target.ws.readyState === target.ws.OPEN && shareRoom(m.deviceId, m.to)) {
        send(target.ws, { type: 'session', action: 'incoming', from: m.deviceId, sessionId: m.sessionId })
      } else {
        send(ws, { type: 'error', reason: 'peer-offline', sessionId: m.sessionId })
      }
    } else if (m.type === 'signal') {
      if (!renew(m.deviceId, ws)) return
      boundId = m.deviceId
      const target = devices.get(m.to)
      if (target && target.ws.readyState === target.ws.OPEN && shareRoom(m.deviceId, m.to)) {
        send(target.ws, { type: 'signal', from: m.deviceId, sessionId: m.sessionId, payload: m.payload })
      }
      // Unknown target / no shared room: dropped. The caller's session
      // will simply time out — no error state machine here on
      // purpose, and cross-room spam is a no-op by construction.
    }
  })
  ws.on('close', () => {
    clearInterval(refill)
    const left = Math.max(0, (socketsByIp.get(ip) ?? 1) - 1)
    if (left) socketsByIp.set(ip, left); else socketsByIp.delete(ip)
    // Drop the id only if THIS socket still owns it. A socket that
    // lingered after its presence expired (iOS suspends sockets without
    // closing them) must not remove the registration a NEWER socket
    // re-claimed in the meantime.
    if (boundId && devices.get(boundId)?.ws === ws) broadcastRooms(dropDevice(boundId))
  })
})

// Expire stale presence entries (e.g. a device that died without closing).
const expiry = setInterval(() => {
  const now = Date.now()
  const affected = new Set()
  for (const [id, d] of devices) {
    if (d.expires < now) for (const room of dropDevice(id)) affected.add(room)
  }
  if (affected.size) broadcastRooms(affected)
}, 5000).unref()

console.log(`[clea-signal] room-scoped signaling relay on ws://127.0.0.1:${PORT}`)

// As PID 1 in a container, the kernel discards SIGINT/SIGTERM for which
// no handler is installed — the default "terminate" disposition does
// not apply, so `podman stop` / Ctrl+C would only end in SIGKILL.
// Installing a handler both restores termination and lets clients get
// a clean close instead of a dropped socket.
let shuttingDown = false
const shutdown = (signal) => {
  if (shuttingDown) return process.exit(0) // second signal: stop waiting
  shuttingDown = true
  console.log(`[clea-signal] ${signal} received, shutting down`)
  clearInterval(expiry)
  for (const ws of wss.clients) ws.close(1001, 'server shutting down')
  wss.close(() => process.exit(0))
  // A client that never answers the close handshake must not keep the
  // relay (and the stop) hanging until SIGKILL.
  setTimeout(() => process.exit(0), 5000).unref()
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
