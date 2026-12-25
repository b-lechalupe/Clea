// WebRTC transport over the local signaling relay.
//
// Two REAL browser contexts (SYNC-TEST.html harness) rendezvous through
// the locally launched relay (tools/signal) — presence -> call -> SDP
// exchange -> NAT traversal -> data channel — and then run the Sync V2
// protocol (runSessionV2) over that channel. No loopback: this is the
// only m6 spec where packets actually cross a wire (localhost, but a
// wire).
//
// dev server must be running (repo convention): npm run dev

import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startRelay } from '../helpers/relay'
import { remoteFingerprint } from '../../src/lib/sync/webrtc'
import type { SyncState as Snapshot } from '../../src/lib/sync/merge-v2'
import type { ConversationRow, MessageRow, ProjectRow } from '../../src/lib/db'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8791)
const SIGNAL_URL = `ws://127.0.0.1:${PORT}`

const empty = (patch: Partial<Snapshot> = {}): Snapshot => ({
  projects: [],
  conversations: [],
  messages: [],
  wiki: [],
  wikiRevisions: [],
  tombstones: {},
  ...patch,
})

const project = (id: string, name: string, updatedAt: number): ProjectRow => ({
  id, name, systemPrompt: '', model: 'm', createdAt: 1000, updatedAt,
})

const conv = (id: string, updatedAt: number, patch: Partial<ConversationRow> = {}): ConversationRow => ({
  id, projectId: 'root', title: `title-${id}`, confidential: false, model: 'm',
  createdAt: 1000, updatedAt, ...patch,
})

const msg = (c: string, n: string | number, seq: number, updatedAt = 1000 + (typeof n === 'number' ? n : 0)): MessageRow => ({
  seq, conversationId: c, role: 'user',
  content: `${c}:${n}`, mid: `${c}:${n}`, updatedAt, createdAt: updatedAt,
})

interface SessionResult {
  peer: { deviceId: string; deviceName?: string }
  report: { messages: number }
  snapshot: Snapshot
}

const runSession = (page: Page, args: Record<string, unknown>): Promise<SessionResult> =>
  page.evaluate(async (a) => {
    const harness = (window as unknown as {
      __sync: { runSession: (x: typeof a) => Promise<SessionResult> }
    }).__sync
    return harness.runSession(a)
  }, args)

let relay: ChildProcess

test.beforeAll(async () => {
  relay = await startRelay(PORT)
})

test.afterAll(() => relay?.kill())

// The relay carries the SDP text, so it can put a session-level
// fingerprint (the honest peer's, the one the old first-match regex read) and
// a media-level one (its own) — media-level is what the browser checks the
// DTLS certificate against (RFC 8122). A peer SDP whose fingerprint lines do
// not all agree is refused before any data moves.
test('a peer SDP with two different DTLS fingerprints is refused', () => {
  const honest = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC\r\nm=application 9 UDP/DTLS/SCTP webrtc\r\n'
  expect(remoteFingerprint(honest)).toBe('sha-256 AA:BB:CC')
  // The same value twice (session-level + media-level) is still one DTLS
  // connection: legitimate, so it is accepted.
  expect(remoteFingerprint(honest + 'a=fingerprint:sha-256 AA:BB:CC\r\n')).toBe('sha-256 AA:BB:CC')
  expect(() => remoteFingerprint(honest + 'a=fingerprint:sha-256 DE:AD:BE:EF\r\n')).toThrow(/conflicting/)
  // A relay that strips the fingerprint cannot be verified either.
  expect(() => remoteFingerprint('v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc\r\n')).toThrow(/no DTLS fingerprint/)
})

test('ping-pong: two browser contexts rendezvous and exchange over the data channel', async ({ context }) => {
  const pageA = await context.newPage()
  const pageB = await context.newPage()
  await pageA.goto('/e2e/SYNC-TEST.html')
  await pageB.goto('/e2e/SYNC-TEST.html')

  // stunUrls: [] — same-host pair, host candidates suffice; keeps the
  // suite from depending on an internet STUN server.
  const [ra, rb] = await Promise.all([
    runSession(pageA, { signalUrl: SIGNAL_URL, selfId: 'dev-a', peerId: 'dev-b', role: 'offerer', snapshot: empty(), stunUrls: [] }),
    runSession(pageB, { signalUrl: SIGNAL_URL, selfId: 'dev-b', peerId: 'dev-a', role: 'answerer', snapshot: empty(), stunUrls: [] }),
  ])

  // The hello crossed in both directions; nothing to merge.
  expect(ra.peer.deviceId).toBe('dev-b')
  expect(rb.peer.deviceId).toBe('dev-a')
  expect(ra.report.messages).toBe(0)
  expect(rb.report.messages).toBe(0)
})

test('diverged devices sync through WebRTC and converge (D1/D3)', async ({ context }) => {
  const pageA = await context.newPage()
  const pageB = await context.newPage()
  await pageA.goto('/e2e/SYNC-TEST.html')
  await pageB.goto('/e2e/SYNC-TEST.html')

  // The same diverged-tip scenario as above, over a real connection.
  const A0 = empty({
    projects: [project('p1', 'A name', 2000)],
    conversations: [conv('c1', 3000)],
    messages: [msg('c1', 1, 1), msg('c1', 2, 2), msg('c1', 'a', 3, 3000)],
  })
  const B0 = empty({
    projects: [project('p1', 'B name', 2500)],
    conversations: [conv('c1', 3000)],
    messages: [msg('c1', 1, 1), msg('c1', 2, 2), msg('c1', 'b', 3, 3000)],
  })

  const [ra, rb] = await Promise.all([
    runSession(pageA, { signalUrl: SIGNAL_URL, selfId: 'dev-a', peerId: 'dev-b', role: 'offerer', snapshot: A0, stunUrls: [] }),
    runSession(pageB, { signalUrl: SIGNAL_URL, selfId: 'dev-b', peerId: 'dev-a', role: 'answerer', snapshot: B0, stunUrls: [] }),
  ])

  // Sync V2: no fork — one conversation, both branches, on both sides.
  const mids = (s: Snapshot) => s.messages.filter((m) => m.conversationId === 'c1').map((m) => m.mid).sort()
  for (const r of [ra, rb]) {
    expect(r.snapshot.conversations.map((c) => c.id)).toEqual(['c1'])
    expect(mids(r.snapshot)).toEqual(['c1:1', 'c1:2', 'c1:a', 'c1:b'])
  }
  expect(ra.report.messages).toBe(1)
  expect(rb.report.messages).toBe(1)

  // LWW agrees on both sides.
  expect(ra.snapshot.projects[0].name).toBe('B name')
  expect(rb.snapshot.projects[0].name).toBe('B name')
})

// Chromium caps ONE data-channel message at ~256 KiB (a=max-message-size;
// a bigger d.send() throws and the used-to-hang session waited out the 60 s
// timeout). The transport must chunk and reassemble; this snapshot is
// ~300 KiB, so an unchunked send cannot get through.
test('snapshot over 256 KiB is chunked and reassembled (P1-5)', async ({ context }) => {
  const pageA = await context.newPage()
  const pageB = await context.newPage()
  await pageA.goto('/e2e/SYNC-TEST.html')
  await pageB.goto('/e2e/SYNC-TEST.html')

  // Incompressible (Sync V2 gzips every frame): 400 KiB of random
  // base64-alphabet text is still well over 256 KiB on the wire.
  const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const big = `x${Array.from({ length: 400 * 1024 }, () => ALPHA[Math.floor(Math.random() * 64)]).join('')}END`
  const A0 = empty({
    conversations: [conv('c1', 3000)],
    messages: [{ ...msg('c1', 'big', 1), content: big, updatedAt: 3000 }],
  })

  const [ra, rb] = await Promise.all([
    runSession(pageA, { signalUrl: SIGNAL_URL, selfId: 'dev-a', peerId: 'dev-b', role: 'offerer', snapshot: A0, stunUrls: [] }),
    runSession(pageB, { signalUrl: SIGNAL_URL, selfId: 'dev-b', peerId: 'dev-a', role: 'answerer', snapshot: empty(), stunUrls: [] }),
  ])

  // B imported A's message; the payload must be INTACT (a truncated or
  // mis-spliced chunk stream would lose the tail or the length).
  const bigA = ra.snapshot.messages.find((m) => m.conversationId === 'c1')
  const bigB = rb.snapshot.messages.find((m) => m.conversationId === 'c1')
  expect(bigA?.content).toBe(big)
  expect(bigB?.content).toBe(big)
  // …and both sides converged on the same row.
  expect(bigB?.mid).toBe(bigA?.mid)
})
