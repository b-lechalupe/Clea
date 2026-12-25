// QR pairing & session authentication.
//
// Each device is its own browser CONTEXT (separate IndexedDB). The
// camera path itself cannot run headless, so the scan is simulated by
// handing the QR payload text to the page (what the camera loop would
// hand it) — and the encode/decode pipeline is still exercised for real
// via a pixels-level roundtrip (QRCode -> canvas -> jsQR -> parse).
//
// dev server must be running (repo convention): npm run dev

import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startRelay } from '../helpers/relay'
import { startStub, completeOnboarding } from '../helpers/stub'
import { makeProof, verifyProof } from '../../src/lib/sync/pairing'
import type { SyncState as Snapshot } from '../../src/lib/sync/merge-v2'
import type { ConversationRow, MessageRow } from '../../src/lib/db'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8793)
const SIGNAL_URL = `ws://127.0.0.1:${PORT}`
const STUN: string[] = [] // same-host: host candidates suffice

const empty = (patch: Partial<Snapshot> = {}): Snapshot => ({
  projects: [],
  conversations: [],
  messages: [],
  wiki: [],
  wikiRevisions: [],
  tombstones: {},
  ...patch,
})

const conv = (id: string, updatedAt: number): ConversationRow => ({
  id, projectId: 'root', title: `title-${id}`, confidential: false, model: 'm',
  createdAt: 1000, updatedAt,
})

const msg = (c: string, n: string | number, seq: number, updatedAt = 1000 + (typeof n === 'number' ? n : 0)): MessageRow => ({
  seq, conversationId: c, role: 'user',
  content: `${c}:${n}`, mid: `${c}:${n}`, updatedAt, createdAt: updatedAt,
})

interface Device {
  deviceId: string
  name: string
}
interface PairingRowLite {
  peerDeviceId: string
  peerName: string
}
interface SessionResult {
  peer: { deviceId: string; deviceName?: string }
  report: { messages: number }
  snapshot: Snapshot
}

// Call a harness function IN the page (functions do not survive
// evaluate serialization, so the harness object itself must not be
// fetched — only results do).
function call<T>(page: Page, fn: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([f, a]) => {
      const h = (window as unknown as { __sync: Record<string, (...x: unknown[]) => Promise<unknown>> }).__sync
      return h[f](...a)
    },
    [fn, args] as [string, unknown[]],
  ) as Promise<T>
}

const session = (page: Page, args: Record<string, unknown>) =>
  call<SessionResult>(page, 'runAuthedSession', args)

let relay: ChildProcess

test.beforeAll(async () => {
  relay = await startRelay(PORT)
})

test.afterAll(() => relay?.kill())

test('QR roundtrip: payload -> pixels -> payload (encode/decode pipeline)', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage()
  await page.goto('/e2e/SYNC-TEST.html')
  const device = await call<Device>(page, 'getDevice')
  const { payload } = await call<{ psk: string; room: string; payload: string }>(page, 'startPairing', device.deviceId, device.name)
  const decoded = await call<Device & { v: number; psk: string; room: string } | null>(page, 'qrRoundtrip', payload)
  expect(decoded).not.toBeNull()
  expect(decoded!.deviceId).toBe(device.deviceId)
  expect(decoded!.name).toBe(device.name)
  expect(decoded!.psk.length).toBe(64)
  expect(decoded!.room.length).toBe(32) // the relay room rides in the QR
  expect(decoded!.v).toBe(3) // v3: so do the sync servers
})

test('a proof signed for one connection is refused on another (P1-1)', () => {
  const psk = 'a'.repeat(64)
  // Both peers of a real session compute the same binding: the two DTLS
  // fingerprints of their connection, sorted (each side sees the same pair).
  const honest = makeProof(psk, 'sess-1', 'dev-a', 'dev-b', 'sha-256 A|sha-256 B')
  expect(verifyProof(psk, 'sess-1', 'dev-a', 'dev-b', honest, 'sha-256 A|sha-256 B')).toBe(true)
  // A relay that answers each device with its OWN SDP has different
  // fingerprints on each side: the peer's proof no longer belongs to the
  // connection it arrives on, and the session is refused before any data
  // moves — the relay cannot read the snapshot.
  expect(verifyProof(psk, 'sess-1', 'dev-a', 'dev-b', honest, 'sha-256 A|sha-256 RELAY')).toBe(false)
})

test('a QR invitation expires: an aged pending secret is gone (P2-2)', async ({ browser }) => {
  const page = await browser.newPage()
  await page.goto('/e2e/SYNC-TEST.html')
  const a = await call<Device>(page, 'getDevice')
  await call(page, 'startPairing', a.deviceId, a.name)
  expect(await call<string | null>(page, 'pendingSecret')).toBeTruthy()

  // Age the record by 11 minutes straight in IndexedDB — there is no
  // clock injection, and rewriting the row is exactly what time does.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('clea')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    try {
      const req = db.transaction('kv', 'readwrite').objectStore('kv').put({
        key: 'pairing.pending',
        value: { psk: 'x'.repeat(64), room: 'old-room', createdAt: Date.now() - 11 * 60_000 },
      })
      await new Promise((res, rej) => { req.onsuccess = () => res(); req.onerror = () => rej(req.error) })
    } finally {
      db.close()
    }
  })

  // Gone: the device no longer treats every roster member as a peer,
  // and the relay room the QR opened is dropped on the next tick.
  expect(await call<string | null>(page, 'pendingSecret')).toBeNull()
  await page.close()
})

test('scan-to-pair: first session pairs both ways, unpaired refused, unpair', async ({ browser }) => {
  // One context per device: separate IndexedDB, separate identity.
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const ctxC = await browser.newContext()
  const pageA = await ctxA.newPage()
  const pageB = await ctxB.newPage()
  const pageC = await ctxC.newPage()
  await Promise.all([pageA, pageB, pageC].map((p) => p.goto('/e2e/SYNC-TEST.html')))

  const a = await call<Device>(pageA, 'getDevice')
  const b = await call<Device>(pageB, 'getDevice')
  const c = await call<Device>(pageC, 'getDevice')
  expect(new Set([a.deviceId, b.deviceId, c.deviceId]).size).toBe(3)

  // 1. A (base) shows a QR; B (rover) scans it.
  const { payload } = await call<{ psk: string; payload: string }>(pageA, 'startPairing', a.deviceId, a.name)
  await call(pageB, 'scanPairing', payload)
  expect(await call<PairingRowLite[]>(pageB, 'listPairings')).toHaveLength(1)
  expect(await call<PairingRowLite[]>(pageA, 'listPairings')).toHaveLength(0) // A learns B at session 1

  // 2. FIRST authenticated session: B's proof is checked against A's
  //    pending secret — A registers B. Both sides end up paired.
  //    ONE sessionId per session: it is in the MAC transcript, so both
  //    sides must agree (in the real flow it travels with the relay call).
  const snapA = empty({ conversations: [conv('c1', 2000)], messages: [msg('c1', 1, 1)] })
  const snapB = empty({ conversations: [conv('c1', 3000)], messages: [msg('c1', 1, 1), msg('c1', 2, 2)] })
  const s1 = crypto.randomUUID()
  const [ra, rb] = await Promise.all([
    session(pageA, { signalUrl: SIGNAL_URL, selfId: a.deviceId, peerId: b.deviceId, role: 'answerer', snapshot: snapA, stunUrls: STUN, sessionId: s1 }),
    session(pageB, { signalUrl: SIGNAL_URL, selfId: b.deviceId, peerId: a.deviceId, role: 'offerer', snapshot: snapB, stunUrls: STUN, sessionId: s1 }),
  ])
  expect(ra.report.messages).toBe(1) // B extended A's chain
  expect(rb.report.messages).toBe(0)
  const aPairings = await call<PairingRowLite[]>(pageA, 'listPairings')
  expect(aPairings).toHaveLength(1)
  expect(aPairings[0].peerDeviceId).toBe(b.deviceId)
  expect(aPairings[0].peerName).toBe(b.name) // name came from B's hello
  expect(await call<PairingRowLite[]>(pageB, 'listPairings')).toHaveLength(1)

  // 3. Unpaired device C cannot sync with A: refused on BOTH sides.
  const s2 = crypto.randomUUID()
  const [rc, rAc] = await Promise.allSettled([
    session(pageC, { signalUrl: SIGNAL_URL, selfId: c.deviceId, peerId: a.deviceId, role: 'offerer', snapshot: snapB, stunUrls: STUN, sessionId: s2 }),
    session(pageA, { signalUrl: SIGNAL_URL, selfId: a.deviceId, peerId: c.deviceId, role: 'answerer', snapshot: snapA, stunUrls: STUN, sessionId: s2 }),
  ])
  expect(rc.status).toBe('rejected')
  expect(rAc.status).toBe('rejected')
  expect(String((rc as PromiseRejectedResult).reason)).toContain('not paired')
  // A's pairing with B is untouched.
  expect(await call<PairingRowLite[]>(pageA, 'listPairings')).toHaveLength(1)

  // 4. Unpair: A removes B; the next session is refused again.
  await call(pageA, 'unpair', b.deviceId)
  expect(await call<PairingRowLite[]>(pageA, 'listPairings')).toHaveLength(0)
  const s3 = crypto.randomUUID()
  const [r2, r2a] = await Promise.allSettled([
    session(pageB, { signalUrl: SIGNAL_URL, selfId: b.deviceId, peerId: a.deviceId, role: 'offerer', snapshot: snapB, stunUrls: STUN, sessionId: s3 }),
    session(pageA, { signalUrl: SIGNAL_URL, selfId: a.deviceId, peerId: b.deviceId, role: 'answerer', snapshot: snapA, stunUrls: STUN, sessionId: s3 }),
  ])
  expect(r2.status).toBe('rejected')
  expect(r2a.status).toBe('rejected')
})

test('settings UI: sync section, QR modal, paired list (G5 dialogs)', async ({ browser }) => {
  const stub = await startStub(workerPort(8794))
  try {
    const page = await (await browser.newContext()).newPage()
    await completeOnboarding(page, workerPort(8794))
    // Settings (post-onboarding) shows the sync section.
    await page.getByTestId('open-settings').click()
    await page.getByTestId('settings-nav-sync').click()
    const section = page.getByTestId('sync-section')
    await expect(section).toBeVisible()
    await expect(page.getByTestId('sync-none')).toBeVisible()

    // The sync is off until servers are chosen: a self-hosted relay
    // nobody listens on (workerPort(8799) is free in this file).
    await page.getByTestId('sync-mode').getByRole('radio', { name: 'Self-hosted' }).click()
    await page.getByTestId('sync-disc-ok').click()
    await page.getByTestId('sync-relay').fill(`ws://127.0.0.1:${workerPort(8799)}`)
    await page.getByTestId('save-settings').click()
    await page.getByTestId('open-settings').click()
    await page.getByTestId('settings-nav-sync').click()

    // Base side: QR modal with a rendered code.
    await page.getByTestId('sync-add-device').click()
    await expect(page.getByTestId('modal')).toBeVisible()
    await expect(page.getByTestId('sync-qr')).toBeVisible()
    await page.getByTestId('modal-confirm').click()

    // Rover side: scan modal opens and the camera is requested (the old
    // deadlock keyed the request off a `play` event a sourceless <video>
    // can never fire). No camera in headless -> the honest
    // "camera unavailable" state appears, never a crash.
    await page.getByTestId('sync-scan').click()
    await expect(page.getByTestId('modal')).toBeVisible()
    await expect(page.getByTestId('sync-scan-error')).toBeVisible({ timeout: 10_000 })

    // The unreachable relay is visible without opening Diagnostics.
    await expect(page.getByTestId('sync-state')).toContainText('Sync server unreachable')
    await expect(page.getByTestId('sync-foreground')).toContainText('only runs while this tab is open')

    // Diagnostics: no relay at that address -> honestly "unreachable"
    // (this is the state that was invisible in the field before).
    await expect(page.getByTestId('sync-diag')).toBeVisible()
    await expect(page.getByTestId('sync-diag-relay')).toContainText('unreachable')
  } finally {
    stub.kill()
  }
})
