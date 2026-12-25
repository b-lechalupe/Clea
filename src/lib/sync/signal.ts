// Cross-device sync — signaling client (.
//
// Talks to the stateless relay (tools/signal/): registers this device's
// presence in its RELAY ROOMS (with a TTL heartbeat), watches the roster
// of devices that are around IN THOSE ROOMS, and relays WebRTC setup
// payloads (SDP offer/answer) to a peer. Sync data never flows over this
// connection — once the WebRTC data channel is up, the relay is out of
// the picture.
//
// rooms are the privacy boundary (public release): each pairing has
// its own room id (from the QR), the relay only shares rosters within a
// room, and a device with no rooms is invisible to everyone. The union
// of the per-room rosters is what roster() reports.
//
// Like a real network, the client BUFFERS: signals and roster updates
// that arrive before the app registers its handlers are queued and
// flushed on registration. Without this, the offerer's SDP would race
// the answerer's handler setup and sessions would silently hang.

export interface IncomingCall {
  from: string
  sessionId: string
}

/** Opaque WebRTC setup payload (e.g. `{ kind: 'offer', sdp }`). */
export type SignalPayload = Record<string, unknown>

export interface SignalClient {
  /** Connect to the relay and register presence in `rooms`. Resolves on
   *  open. A device in no rooms is isolated (sees and is seen by none). */
  connect(url: string, deviceId: string, rooms: string[]): Promise<void>
  /** Update the rooms this device sits in (pairings added/removed).
   *  Re-announces presence; dropped rooms' rosters are cleared locally. */
  setRooms(rooms: string[]): void
  /** Device ids currently known in ANY of our rooms (union). */
  roster(): string[]
  /** Short-lived TURN credential minted by the relay — refreshed
   *  with every presence heartbeat; null when the relay mints none (no
   *  TURN_AUTH_SECRET) or before the first heartbeat reply. */
  turn(): { username: string; credential: string; expires: number } | null
  onRoster(handler: (devices: string[]) => void): void
  onIncoming(handler: (call: IncomingCall) => void): void
  /** Ask the relay to deliver an incoming-call notification to `to`. */
  call(to: string, sessionId: string): void
  sendSignal(to: string, sessionId: string, payload: SignalPayload): void
  /** Returns an unsubscribe function: a finished (or timed-out)
   *  rendezvous must stop listening, or handlers pile up per session. */
  onSignal(handler: (from: string, sessionId: string, payload: SignalPayload) => void): () => void
  /** fires once when the socket closes (the service reconnects). */
  onClose(handler: () => void): void
  /** Fires with the reason when the RELAY reports one: 'device-id-taken'
   *  (Another live socket owns this device id, the socket is then
   *  closed) and 'peer-offline' (a call to a device that is not around:
   *  the caller's own timeout already covers it). */
  onError(handler: (reason: string) => void): void
  close(): void
}

interface QueuedSignal {
  from: string
  sessionId: string
  payload: SignalPayload
}

const HEARTBEAT_MS = 10_000

export function createSignalClient(): SignalClient {
  let ws: WebSocket | null = null
  let deviceId = ''
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let myRooms: string[] = []
  const rosterByRoom = new Map<string, Set<string>>()
  let mintedTurn: { username: string; credential: string; expires: number } | null = null

  const rosterHandlers: Array<(devices: string[]) => void> = []
  const incomingHandlers: Array<(call: IncomingCall) => void> = []
  const signalHandlers: Array<(from: string, sessionId: string, payload: SignalPayload) => void> = []
  let closeHandler: (() => void) | null = null
  const errorHandlers: Array<(reason: string) => void> = []
  // Buffered until a handler registers (see file header).
  const queuedSignals: QueuedSignal[] = []

  const unionRoster = (): string[] => {
    const out = new Set<string>()
    for (const members of rosterByRoom.values()) for (const id of members) out.add(id)
    return [...out]
  }

  const emitRoster = () => {
    const roster = unionRoster()
    for (const h of rosterHandlers) h(roster)
  }

  const onWsMessage = (raw: unknown) => {
    let m: Record<string, unknown>
    try {
      m = JSON.parse(String(raw))
    } catch {
      return
    }
    if (m.type === 'presence' && Array.isArray(m.devices)) {
      rosterByRoom.set(String(m.room ?? ''), new Set(m.devices as string[]))
      const t = m.turn as { username?: unknown; credential?: unknown; expires?: unknown } | undefined
      if (
        t &&
        typeof t.username === 'string' &&
        typeof t.credential === 'string' &&
        typeof t.expires === 'number'
      ) {
        mintedTurn = t as { username: string; credential: string; expires: number }
      }
      emitRoster()
    } else if (m.type === 'session' && m.action === 'incoming') {
      const call: IncomingCall = { from: m.from as string, sessionId: m.sessionId as string }
      for (const h of incomingHandlers) h(call)
    } else if (m.type === 'signal') {
      const sig: QueuedSignal = {
        from: m.from as string,
        sessionId: m.sessionId as string,
        payload: m.payload as SignalPayload,
      }
      if (signalHandlers.length === 0) {
        queuedSignals.push(sig)
        return
      }
      for (const h of signalHandlers) h(sig.from, sig.sessionId, sig.payload)
    } else if (m.type === 'error') {
      // The reason is the whole message: the relay sends it and closes
      //, or sends it for a call nobody is around to answer.
      const reason = String(m.reason ?? '')
      for (const h of errorHandlers) h(reason)
    }
  }

  return {
    connect(url, id, rooms) {
      deviceId = id
      myRooms = [...rooms]
      return new Promise((resolve, reject) => {
        ws = new WebSocket(url)
        ws.onopen = () => {
          sendPresence()
          heartbeat = setInterval(sendPresence, HEARTBEAT_MS)
          resolve()
        }
        ws.onerror = () => reject(new Error(`signaling connect failed: ${url}`))
        ws.onmessage = (ev) => onWsMessage(ev.data)
        ws.onclose = () => {
          if (heartbeat) clearInterval(heartbeat)
          closeHandler?.()
        }
      })
    },
    setRooms(rooms) {
      myRooms = [...rooms]
      // Rooms we left: stop trusting their stale rosters.
      for (const room of [...rosterByRoom.keys()]) {
        if (!myRooms.includes(room)) rosterByRoom.delete(room)
      }
      emitRoster()
      sendPresence()
    },
    roster: () => unionRoster(),
    turn: () => mintedTurn,
    onRoster(handler) {
      rosterHandlers.push(handler)
      // Immediate current state: callers must not have to wait for the
      // next roster change to learn who is around.
      handler(unionRoster())
    },
    onIncoming(handler) {
      incomingHandlers.push(handler)
    },
    call(to, sessionId) {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'call', deviceId, to, sessionId }))
      }
    },
    sendSignal(to, sessionId, payload) {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'signal', deviceId, to, sessionId, payload }))
      }
    },
    onSignal(handler) {
      signalHandlers.push(handler)
      const pending = queuedSignals.splice(0)
      for (const sig of pending) handler(sig.from, sig.sessionId, sig.payload)
      return () => {
        const i = signalHandlers.indexOf(handler)
        if (i >= 0) signalHandlers.splice(i, 1)
      }
    },
    onClose(handler) {
      closeHandler = handler
    },
    onError(handler) {
      errorHandlers.push(handler)
    },
    close() {
      if (heartbeat) clearInterval(heartbeat)
      ws?.close()
      ws = null
    },
  }

  // `this` inside connect's callbacks is the returned object; the helper
  // it needs lives here.
  function sendPresence() {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'presence', deviceId, rooms: myRooms }))
    }
  }
}
