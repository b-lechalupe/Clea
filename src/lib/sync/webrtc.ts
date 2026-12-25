// Cross-device sync — WebRTC transport (.
//
// Implements SyncChannel over an RTCPeerConnection data channel. This is
// the piece that carries the actual sync: DTLS (built into WebRTC) is
// the E2E encryption, so no crypto is designed here — only rendezvous.
//
// Rendezvous flow (both peers run openWebrtcChannel concurrently; the
// offerer must have called the answerer via the signal client first):
//
//   offerer: createDataChannel -> createOffer -> [ICE gathering done]
//            -> send offer SDP through the signal relay
//   answerer: (waiting on the relay) setRemote(offer) -> createAnswer
//            -> [ICE gathering done] -> send answer SDP back
//   both: setRemote(peer SDP) -> data channel opens -> SyncChannel ready
//
// Non-trickle on purpose: each side gathers ICE candidates and sends ONE
// SDP. One message per direction instead of a trickle-candidate state
// machine — the ponytail choice, and plenty for a rendezvous that
// happens on app-open.
//
// But it must NOT wait for gathering to be 'complete': a single
// unanswered STUN/TURN path (a VPN interface, IPv6, a server down) holds
// 'complete' back for ~40 s of browser retries — past the caller's
// rendezvous timeout, so the SDP was never sent (field-measured: every
// session timed out). The SDP goes out at 'complete', or GATHER_GRACE_MS
// after the first non-host candidate (srflx/relay: the ones that cross
// NATs — the grace lets a TURN allocation land too), or at
// GATHER_MAX_MS whatever we have. localDescription carries every
// candidate gathered so far.
//
// Local connections (same LAN / loopback) work on host candidates alone;
// the default STUN server adds Reflexive candidates for the general case.
// tURN (the app's own coturn, ciphertext-only) is used whenever the
// relay has minted a credential — cross-NAT sync is impossible without it.
//
// timeouts are NOT here: the caller times the rendezvous out and
// passes `abort`, which closes the RTCPeerConnection and drops the
// signal handler — otherwise every timed-out attempt left a live
// connection behind (one per 12 s tick).

import type { SyncChannel, WireMessage } from './protocol-v2'
import type { SignalClient } from './signal'

export interface WebrtcOptions {
  signal: SignalClient
  peerDeviceId: string
  sessionId: string
  role: 'offerer' | 'answerer'
/** STUN server URLs (default: the app's own sync host, so no
 *  third party is contacted for rendezvous). */
  stunUrls?: string[]
  /** optional TURN fallback. One entry per TRANSPORT: the browser
   *  rejects a single URL carrying `transport=udp,tcp`. */
  turnUrls?: string[]
  turnUsername?: string
  turnCredential?: string
  /** Abort the rendezvous (caller's timeout): closes the connection. */
  abort?: AbortSignal
}

// STUN/TURN URLs come from the resolved Settings.sync (see
// servers.ts): managed uses Clea's own host, self uses the user's
// addresses. No default here — an empty list means host candidates
// only. (Google's public STUN used to be the default: it leaked the
// user's IP to a third party.)

/** Every DTLS fingerprint line of an SDP: the identity of the
 *  encrypted connection the sync actually rides on, which the pairing proof
 *  is bound to. */
function allFingerprints(sdp: string | undefined): string[] {
  return [...(sdp ?? '').matchAll(/a=fingerprint:([^\r\n]+)/gi)].map((m) => m[1].trim())
}

/**
 * The PEER's DTLS fingerprint. The relay carries the SDP text, so it
 * can write two fingerprint lines: a session-level one with the honest peer's
 * fingerprint (what the old first-match regex read) and a media-level one
 * with its own — media-level wins (RFC 8122), so the browser checks the DTLS
 * certificate against the relay while the pairing proof was bound to the
 * peer. Both sides then compute the same, honest binding and the relay reads
 * the snapshot.
 *
 * Refuse any peer SDP whose fingerprint lines are not all the same value:
 * with a single value the browser has to validate against the fingerprint we
 * bound. (Real browsers emit one line — DTLS is per connection and BUNDLE is
 * always on — so this never rejects a legitimate session.)
 */
export function remoteFingerprint(sdp: string): string {
  const fps = allFingerprints(sdp)
  if (fps.length === 0) throw new Error('peer SDP carries no DTLS fingerprint')
  if (fps.some((f) => f !== fps[0])) {
    throw new Error('peer SDP carries conflicting DTLS fingerprints (tampered relay?)')
  }
  return fps[0]
}

/** SDP send policy (see header): grace after the first NAT-crossing
 *  candidate, and a hard cap on the whole gathering wait. */
const GATHER_GRACE_MS = 2_500
const GATHER_MAX_MS = 5_000

/**
 * Open a SyncChannel to `peerDeviceId` over WebRTC. Resolves when the
 * data channel is open. The signal client must already be connected.
 */
export function openWebrtcChannel(opts: WebrtcOptions): Promise<SyncChannel> {
  return new Promise((resolve, reject) => {
    const iceServers: RTCIceServer[] = []
    const stunUrls = opts.stunUrls ?? []
    if (stunUrls.length > 0) iceServers.push({ urls: stunUrls })
    if (opts.turnUrls?.length) {
      iceServers.push({
        urls: opts.turnUrls,
        username: opts.turnUsername,
        credential: opts.turnCredential,
      })
    }
    const pc = new RTCPeerConnection({ iceServers })
    let settled = false
    let unsubscribe = () => {}
    let peerFingerprint = '' // from the peer's SDP, as we received it

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      unsubscribe()
      pc.close()
      reject(err)
    }

    if (opts.abort?.aborted) return fail(new Error('rendezvous aborted'))
    opts.abort?.addEventListener('abort', () => fail(new Error('rendezvous aborted')), { once: true })

    // First NAT-crossing candidate (srflx/relay) — starts the grace period.
    let firstUsefulAt: number | null = null
    pc.addEventListener('icecandidate', (e) => {
      if (firstUsefulAt == null && e.candidate && /\btyp (srflx|relay)\b/.test(e.candidate.candidate)) {
        firstUsefulAt = Date.now()
      }
    })

    // Wait until the local SDP is good enough to send (see header):
    // complete, or grace after the first useful candidate, or the cap.
    const whenGatheringReady = () =>
      new Promise<void>((res, rej) => {
        const started = Date.now()
        const tick = () => {
          if (settled) return rej(new Error('channel closed during ICE gathering'))
          if (pc.iceGatheringState === 'complete') return res()
          const now = Date.now()
          if (firstUsefulAt != null && now - firstUsefulAt >= GATHER_GRACE_MS) return res()
          if (now - started >= GATHER_MAX_MS) return res()
          setTimeout(tick, 50)
        }
        tick()
      })

    const wireChannel = (d: RTCDataChannel) => {
      // Data channels are ordered + reliable by default (SCTP) — exactly
      // what the in-order sync protocol needs. But they are NOT
      // transparently fragmented: Chromium caps one message at
      // ~256 KiB (a=max-message-size) and d.send() of a bigger string
      // THROWS, so a big frame would kill every session with a
      // Chromium/iOS peer (a first session between two large workspaces
      // is one). The
      // adapter chunks at 32 KiB chars (worst case 4 UTF-8 bytes/char
      // = 128 KiB, well under the cap) and paces on bufferedAmount so
      // the send buffer cannot overflow (Chromium closes the channel
      // then). Chunks ride as { c, i, n, s } frames — plain SyncMessages
      // carry a `type`, never a `c` — and are reassembled before the
      // handler sees them, so the protocol stays byte-identical.
      const CHUNK = 32 * 1024
      const HIGH_WATER = 256 * 1024
      // Bounded drain on close: see close() below (the settle/close race).
      const DRAIN_MS = 10_000
      let queue: string[] = []
      let waiting = false // parked on bufferedamountlow
      let dead = false // transport error reported; stop everything
      let closed = false // WE initiated the close
      let reportError: ((err: Error) => void) | null = null
      let parts: string[] | null = null
      let partsN = 0

      const flush = () => {
        if (dead || waiting) return
        while (queue.length > 0) {
          if (d.bufferedAmount > HIGH_WATER) {
            waiting = true
            d.bufferedAmountLowThreshold = HIGH_WATER
            d.addEventListener('bufferedamountlow', () => {
              waiting = false
              flush()
            }, { once: true })
            return
          }
          const frame = queue.shift()!
          try {
            d.send(frame)
          } catch (err) {
            dead = true
            reportError?.(new Error(`sync send failed: ${err instanceof Error ? err.message : String(err)}`))
            return
          }
        }
      }

      const wireSend = (m: WireMessage) => {
        if (dead || closed) return
        if (d.readyState !== 'open') {
          dead = true
          reportError?.(new Error('sync channel closed'))
          return
        }
        const text = JSON.stringify(m)
        if (text.length <= CHUNK) {
          queue.push(text)
        } else {
          const n = Math.ceil(text.length / CHUNK)
          for (let i = 0; i < n; i++) {
            queue.push(JSON.stringify({ c: 1, i, n, s: text.slice(i * CHUNK, (i + 1) * CHUNK) }))
          }
        }
        flush()
      }

      // Data channels are ordered + reliable by default (SCTP) — chunks
      // arrive in order, so reassembly is just "collect n slices".
      const wireMessage = (handler: (m: WireMessage) => void) => {
        d.onmessage = (ev) => {
          let m: unknown
          try {
            m = JSON.parse(String(ev.data))
          } catch {
            return // never let a bad frame kill the channel
          }
          const f = m as { c?: unknown; n?: unknown; s?: unknown }
          if (f && typeof f.c === 'number' && f.c === 1) {
            if (partsN !== (f.n as number)) {
              parts = []
              partsN = f.n as number
            }
            parts!.push(f.s as string)
            if (parts!.length < partsN) return
            const text = parts!.join('')
            parts = null
            partsN = 0
            try {
              handler(JSON.parse(text) as WireMessage)
            } catch {
              return // corrupted reassembly: drop, protocol times out
            }
            return
          }
          handler(m as WireMessage)
        }
      }

      d.onopen = () => {
        if (settled) return d.close()
        settled = true
        unsubscribe() // SDP exchange is over
        resolve({
          send: wireSend,
          onMessage: wireMessage,
          // The two DTLS fingerprints of THIS connection, sorted so both
          // peers compute the same string without knowing who offered
          //. Empty when the SDP carries no fingerprint line — the
          // proof then behaves as before (unbound).
          binding: [allFingerprints(pc.localDescription?.sdp)[0] ?? '', peerFingerprint]
            .sort().join('|'),
          onError: (h) => {
            reportError = h
          },
          close: () => {
            // Do NOT tear down while the peer may still be receiving:
            // the session settles on RECEIVE, not delivery — our frames
            // (chunked, paced) can still be sitting in the JS
            // queue / send buffer when the caller closes, and
            // pc.close() drops it. The peer's channel then closes
            // mid-transfer and rejects with "sync channel closed".
            // Drain the queue and the browser buffer
            // first — the channel is ordered, so everything queued
            // lands before the close indication — then close. Bounded:
            // a dead link must not hold teardown; the peer has its own
            // fail-fast, and the next 12 s tick re-syncs (the transfer
            // is a diff merge, so a skipped round loses nothing).
            if (closed) return
            closed = true
            void (async () => {
              const t0 = Date.now()
              while (
                Date.now() - t0 < DRAIN_MS &&
                d.readyState === 'open' &&
                (queue.length > 0 || d.bufferedAmount > 0)
              ) {
                flush()
                await new Promise((r) => setTimeout(r, 25))
              }
              d.close()
              pc.close()
            })()
          },
        })
      }
      // A channel that dies mid-session must fail the session at once
      // before, both sides waited out the 60 s session timeout.
      // A close WE initiate follows a settled session (or an abort) —
      // report nothing. A close that arrives on its own means the peer
      // went away or the transport died (phone locked, network switch,
      // dead TURN path); the ICE state in the message tells "network
      // dropped" (ice: failed/disconnected) from "peer finished first"
      // (ice: completed) in the sync log.
      d.onclose = () => {
        dead = true
        if (!closed) {
          reportError?.(new Error(
            `sync channel closed (ice: ${pc.iceConnectionState}, connection: ${pc.connectionState})`,
          ))
        }
        pc.close()
      }
    }

    // SDP exchange, relayed. The signal client buffers these if we
    // register after the peer's offer already arrived.
    unsubscribe = opts.signal.onSignal(async (from, sessionId, payload) => {
      if (sessionId !== opts.sessionId || from !== opts.peerDeviceId) return
      const sdp = payload.sdp
      if (typeof sdp !== 'string') return
      try {
        if (payload.kind === 'offer') {
          peerFingerprint = remoteFingerprint(sdp)
          await pc.setRemoteDescription({ type: 'offer', sdp })
          const answer = await pc.createAnswer()
          await pc.setLocalDescription(answer)
          await whenGatheringReady()
          opts.signal.sendSignal(opts.peerDeviceId, opts.sessionId, {
            kind: 'answer',
            sdp: pc.localDescription?.sdp,
          })
        } else if (payload.kind === 'answer') {
          peerFingerprint = remoteFingerprint(sdp)
          await pc.setRemoteDescription({ type: 'answer', sdp })
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    })

    if (opts.role === 'offerer') {
      wireChannel(pc.createDataChannel('sync'))
      void (async () => {
        try {
          const offer = await pc.createOffer()
          await pc.setLocalDescription(offer)
          await whenGatheringReady()
          opts.signal.sendSignal(opts.peerDeviceId, opts.sessionId, {
            kind: 'offer',
            sdp: pc.localDescription?.sdp,
          })
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)))
        }
      })()
    } else {
      pc.ondatachannel = (e) => wireChannel(e.channel)
    }
  })
}
