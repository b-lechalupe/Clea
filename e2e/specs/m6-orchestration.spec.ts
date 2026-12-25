// Orchestration + triggers.
//
// Two REAL devices (browser contexts, SYNC-TEST.html harness) run the
// RESIDENT service: presence on the local relay, roster watching, the
// lower-id initiator rule, the full authenticated session, applyV2
// into each Dexie, and the local rendezvous outcome log. This is the
// first spec where the sync pipeline touches the real database of each
// side; earlier specs exchanged in-memory snapshots.
//
// dev server must be running (repo convention): npm run dev

import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startRelay } from '../helpers/relay'
import type { SyncState as Snapshot } from '../../src/lib/sync/merge-v2'
import type { ConversationRow, MessageRow } from '../../src/lib/db'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8795)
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

const conv = (id: string, updatedAt: number): ConversationRow => ({
  id, projectId: 'root', title: `title-${id}`, confidential: false, model: 'm',
  createdAt: 1000, updatedAt,
})

const msg = (c: string, n: string | number, seq: number, updatedAt = 1000 + (typeof n === 'number' ? n : 0)): MessageRow => ({
  seq, conversationId: c, role: 'user',
  content: `${c}:${n}`, mid: `${c}:${n}`, updatedAt, createdAt: updatedAt,
})

function call<T>(page: Page, fn: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([f, a]) => {
      const h = (window as unknown as { __sync: Record<string, (...x: unknown[]) => Promise<unknown>> }).__sync
      return h[f](...a)
    },
    [fn, args] as [string, unknown[]],
  ) as Promise<T>
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Everything that must agree once two devices have converged. */
function norm(s: Snapshot): string {
  return JSON.stringify({
    projects: s.projects.map((p) => p.id).sort(),
    convs: s.conversations.map((c) => c.id).sort(),
    convTs: Object.fromEntries(s.conversations.map((c) => [c.id, c.updatedAt])),
    msgs: s.messages.map((m) => `${m.conversationId}:${m.mid ?? '?'}@${m.updatedAt ?? 0}`).sort(),
    tombs: Object.entries(s.tombstones).sort(),
  })
}

async function openDevice(browser: import('@playwright/test').Browser, snapshot: Snapshot) {
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  await page.goto('/e2e/SYNC-TEST.html')
  // Point this "device" at the local relay with no STUN/TURN
  // (same-host rendezvous on host candidates), so the suite stays
  // hermetic/offline-capable.
  await call(page, 'configureSync', SIGNAL_URL)
  await call(page, 'seedDb', snapshot)
  await call(page, 'startService')
  return { page, ctx }
}

async function waitConvergence(pageA: Page, pageB: Page, timeoutMs = 45_000) {
  const t0 = Date.now()
  let a: Snapshot | null = null
  let b: Snapshot | null = null
  while (Date.now() - t0 < timeoutMs) {
    a = await call<Snapshot>(pageA, 'readDb')
    b = await call<Snapshot>(pageB, 'readDb')
    if (norm(a) === norm(b)) return { a, b }
    await sleep(2_000)
  }
  return { a, b }
}

let relay: ChildProcess

test.beforeAll(async () => {
  relay = await startRelay(PORT)
})

test.afterAll(() => relay?.kill())

test('two diverged devices converge when one opens (auto-sync, D1/D3)', async ({ browser }) => {
  // A: c1 [m1], a private cA.
  // B: c1 [m1, m2] (extended), a private cB, and a tombstone for cA
  //    (B deleted it — the delete must win against A's live copy);
  //    (shared settings: tests/shared-sync.test.ts).
  const snapA = empty({
    conversations: [conv('c1', 2000), conv('cA', 1500)],
    messages: [msg('c1', 1, 1), msg('cA', 1, 1, 1500)],
  })
  const snapB = empty({
    conversations: [conv('c1', 3000), conv('cB', 1200)],
    messages: [msg('c1', 1, 1), msg('c1', 2, 2, 3000), msg('cB', 1, 1, 1200)],
    tombstones: { 'conv:cA': 2500 },
  })

  const A = await openDevice(browser, snapA)
  await sleep(1_000) // A is present; B opens "later"
  const B = await openDevice(browser, snapB)

  // Pair the two devices (in the real flow: QR scan — here: the pairing
  // rows directly). Without pairings the service correctly ignores each
  // other.
  const ida = await call<{ deviceId: string; name: string }>(A.page, 'getDevice')
  const idb = await call<{ deviceId: string; name: string }>(B.page, 'getDevice')
  const psk = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
  const room = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
  await Promise.all([
    call(A.page, 'savePairing', idb.deviceId, idb.name, psk, room),
    call(B.page, 'savePairing', ida.deviceId, ida.name, psk, room),
  ])

  const { a, b } = await waitConvergence(A.page, B.page)
  expect(norm(a!)).toBe(norm(b!))

  // The converged shape, checked on BOTH sides:
  const s = b!
  expect(s.conversations.map((c) => c.id).sort()).toEqual(['c1', 'cB'])
  expect(s.messages.filter((m) => m.conversationId === 'c1').length).toBe(2)
  expect(s.tombstones['conv:cA']).toBe(2500) // delete won, kept as marker
  // Settings LWW (A's language at 100) ships with Sync V2.

  // The outcome log: one OK per device, and the roles prove the
  // initiator rule (exactly one offer, exactly one answer — no
  // double-offer race).
  const la = await call<{ log: Array<{ outcome: string; role: string }> }>(A.page, 'getSync')
  const lb = await call<{ log: Array<{ outcome: string; role: string }> }>(B.page, 'getSync')
  const oks = [...la.log, ...lb.log].filter((e) => e.outcome === 'ok')
  expect(oks).toHaveLength(2)
  expect(oks.map((e) => e.role).sort()).toEqual(['answer', 'init'])

  await A.ctx.close()
  await B.ctx.close()
})

test('no peer around: calm, quiet, nothing lost', async ({ browser }) => {
  const snap = empty({
    conversations: [conv('c1', 2000)],
    messages: [msg('c1', 1, 1)],
  })
  const A = await openDevice(browser, snap)
  // Let the first tick run (1.5s after connect) with an empty roster.
  await sleep(4_000)

  const info = await call<{ busy: boolean; lastSyncAt: number | null; log: Array<{ outcome: string }> }>(A.page, 'getSync')
  expect(info.busy).toBe(false)
  expect(info.lastSyncAt).toBeNull()
  // Silence is the contract: no peer is NOT a failure — the log stays
  // empty and there is no error state to show.
  expect(info.log.filter((e) => e.outcome === 'fail')).toHaveLength(0)

  // A manual attempt with nobody around is equally quiet…
  await call(A.page, 'syncNow')
  await sleep(1_500)
  const info2 = await call<{ busy: boolean; log: Array<unknown> }>(A.page, 'getSync')
  expect(info2.busy).toBe(false)
  expect(info2.log).toHaveLength(0)

  // …and nothing was lost.
  const after = await call<Snapshot>(A.page, 'readDb')
  expect(after.conversations.map((c) => c.id)).toEqual(['c1'])
  expect(after.messages).toHaveLength(1)

  await A.ctx.close()
})

test('fresh install (empty side) converges with a data-bearing device', async ({ browser }) => {
  // A is a FRESH device: no projects, no conversations, no pairings —
  // plus a pending QR (the user just showed it), exactly like a fresh
  // laptop mid-pairing. B carries data and holds the pairing (it scanned).
  const snapFresh = empty()
  const snapFull = empty({
    conversations: [conv('c1', 2000), conv('c2', 1200)],
    messages: [msg('c1', 1, 1), msg('c1', 2, 2, 2500), msg('c2', 1, 1, 1200)],
  })

  const A = await openDevice(browser, snapFresh)
  const ida = await call<{ deviceId: string; name: string }>(A.page, 'getDevice')
  const { psk, room } = await call<{ psk: string; room: string; payload: string }>(A.page, 'startPairing', ida.deviceId, ida.name)

  const B = await openDevice(browser, snapFull)
  await call(B.page, 'savePairing', ida.deviceId, ida.name, psk, room)

  const { a, b } = await waitConvergence(A.page, B.page)
  expect(norm(a!)).toBe(norm(b!))

  // The empty side imported everything…
  expect(a!.conversations.map((c) => c.id).sort()).toEqual(['c1', 'c2'])
  expect(a!.messages).toHaveLength(3)
  // …and its first session registered the pairing (base learns rover).
  const aPairings = await call<unknown[]>(A.page, 'listPairings')
  expect(aPairings).toHaveLength(1)
  // (Shared settings are covered by tests/shared-sync.test.ts.)

  await A.ctx.close()
  await B.ctx.close()
})

test('rooms are private: two pairs on one relay never see each other', async ({ browser }) => {
  // The public-release privacy contract: the relay is shared by ALL
  // users, so presence must be scoped per pairing. Four devices in two
  // rooms (pairings A-B and C-D): each pair converges, but no device of
  // one pair ever appears in the other pair's roster, and no data can
  // cross rooms (an unpaired device cannot even start a session).
  const mk = (id: string): Snapshot => empty({
    conversations: [conv(id, 100)],
    messages: [msg(id, 1, 1)],
  })
  const A = await openDevice(browser, mk('cA'))
  const B = await openDevice(browser, mk('cB'))
  const C = await openDevice(browser, mk('cC'))
  const D = await openDevice(browser, mk('cD'))
  const ids = {
    A: await call<{ deviceId: string }>(A.page, 'getDevice'),
    B: await call<{ deviceId: string }>(B.page, 'getDevice'),
    C: await call<{ deviceId: string }>(C.page, 'getDevice'),
    D: await call<{ deviceId: string }>(D.page, 'getDevice'),
  }
  const psk = 'ff'.repeat(32)
  const room1 = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
  const room2 = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
  await Promise.all([
    call(A.page, 'savePairing', ids.B.deviceId, 'B', psk, room1),
    call(B.page, 'savePairing', ids.A.deviceId, 'A', psk, room1),
    call(C.page, 'savePairing', ids.D.deviceId, 'D', psk, room2),
    call(D.page, 'savePairing', ids.C.deviceId, 'C', psk, room2),
  ])

  // Both pairs converge (sync inside a room works) …
  const { a, b } = await waitConvergence(A.page, B.page)
  expect(norm(a!)).toBe(norm(b!))
  await waitConvergence(C.page, D.page)

  // … and each device sees only its own pair on the shared relay.
  // The data can converge BEFORE the roster update that includes the
  // peer has landed (the lower-id device starts the call regardless of its
  // own roster), so read the roster with a poll, not a one-shot read.
  const roster = async (p: Page) => (await call<{ roster: string[] }>(p, 'getSync')).roster
  await expect.poll(() => roster(A.page).then((r) => r.includes(ids.B.deviceId)), { timeout: 15_000 }).toBe(true)
  const ra = await roster(A.page)
  expect(ra).not.toContain(ids.C.deviceId)
  expect(ra).not.toContain(ids.D.deviceId)
  await expect.poll(() => roster(C.page).then((r) => r.includes(ids.D.deviceId)), { timeout: 15_000 }).toBe(true)
  const rc = await roster(C.page)
  expect(rc).not.toContain(ids.A.deviceId)
  expect(rc).not.toContain(ids.B.deviceId)

  // And no data crossed rooms: C's database holds only its pair's data.
  const cdb = await call<Snapshot>(C.page, 'readDb')
  expect(cdb.conversations.map((c) => c.id).sort()).toEqual(['cC', 'cD'])

  await Promise.all([A, B, C, D].map((d) => d.ctx.close()))
})

// ---- Sync V2 ---------------------------------------------------------------

/** Two paired devices on the relay, seeded with raw V2 rows. */
async function pairedV2(browser: import('@playwright/test').Browser, a: unknown, b: unknown) {
  const A = await openDevice(browser, empty())
  const B = await openDevice(browser, empty())
  await call(A.page, 'seedV2', a)
  await call(B.page, 'seedV2', b)
  const ida = await call<{ deviceId: string; name: string }>(A.page, 'getDevice')
  const idb = await call<{ deviceId: string; name: string }>(B.page, 'getDevice')
  const psk = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
  const room = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
  await Promise.all([
    call(A.page, 'savePairing', idb.deviceId, idb.name, psk, room),
    call(B.page, 'savePairing', ida.deviceId, ida.name, psk, room),
  ])
  return { A, B }
}
type Rows = { conversations: ConversationRow[]; messages: MessageRow[] }
const shape = (r: Rows) => JSON.stringify({
  convs: r.conversations.map((c) => c.id).sort(),
  msgs: r.messages.map((m) => `${m.conversationId}|${m.mid}|${m.parentMid}`).sort(),
})
const v2msg = (c: string, mid: string, parentMid: string | null, createdAt: number) =>
  ({ conversationId: c, mid, parentMid, role: 'user', content: mid, createdAt })
const okCount = async (page: Page) =>
  (await call<{ log: Array<{ outcome: string }> }>(page, 'getSync')).log.filter((e) => e.outcome === 'ok').length

test('the service runs Sync V2: an edit and a continuation are two branches of ONE conversation', async ({ browser }) => {
  const shared = [v2msg('c1', 'u1', null, 1), v2msg('c1', 'a1', 'u1', 2)]
  const { A, B } = await pairedV2(browser,
    { conversations: [conv('c1', 2000)], messages: [...shared, v2msg('c1', 'u2', 'a1', 3)] },
    { conversations: [conv('c1', 3000)], messages: [...shared, v2msg('c1', 'u2b', 'a1', 4)] })
  let a: Rows | null = null
  let b: Rows | null = null
  for (const t0 = Date.now(); Date.now() - t0 < 45_000; await sleep(1_000)) {
    a = await call<Rows>(A.page, 'readV2')
    b = await call<Rows>(B.page, 'readV2')
    if (shape(a) === shape(b)) break
  }
  expect(shape(a!)).toBe(shape(b!))
  expect(a!.conversations.map((c) => c.id)).toEqual(['c1']) // no "(other device)" fork
  expect(a!.messages.map((m) => m.mid).sort()).toEqual(['a1', 'u1', 'u2', 'u2b'])
  await A.ctx.close()
  await B.ctx.close()
})

test('Both devices press "Sync now" at once — one session, both complete quickly', async ({ browser }) => {
  const { A, B } = await pairedV2(browser, {}, {})
  // First, the automatic sync.
  await expect.poll(async () => (await okCount(A.page)) + (await okCount(B.page)), { timeout: 30_000 }).toBe(2)
  const fails = async (page: Page) =>
    (await call<{ log: Array<{ outcome: string }> }>(page, 'getSync')).log.filter((e) => e.outcome === 'fail').length
  const failsBefore = (await fails(A.page)) + (await fails(B.page))
  await Promise.all([call(A.page, 'syncNow'), call(B.page, 'syncNow')])
  // Before the fix both initiated, ignored each other's call and waited
  // out the 20 s rendezvous timeout.
  await expect.poll(async () => [await okCount(A.page), await okCount(B.page)], { timeout: 12_000 }).toEqual([2, 2])
  expect((await fails(A.page)) + (await fails(B.page))).toBe(failsBefore)
  await A.ctx.close()
  await B.ctx.close()
})

test('A second tab of the same device is told its id is taken, and stops reconnecting', async ({ browser }) => {
  const A = await openDevice(browser, empty())
  await expect.poll(async () => (await call<{ connected: boolean }>(A.page, 'getSync')).connected, { timeout: 10_000 }).toBe(true)
  // Same browser context = same IndexedDB = same device id.
  const tab = await A.ctx.newPage()
  await tab.goto('/e2e/SYNC-TEST.html')
  await call(tab, 'configureSync', SIGNAL_URL)
  await call(tab, 'startService')
  await expect.poll(async () => (await call<{ relayError: string | null }>(tab, 'getSync')).relayError, { timeout: 10_000 }).toBe('device-id-taken')
  expect((await call<{ relayError: string | null }>(A.page, 'getSync')).relayError).toBeNull()
  await A.ctx.close()
})
