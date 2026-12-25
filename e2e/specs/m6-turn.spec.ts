// TURN credentials are short-lived and minted by the relay
// (RFC 8489: username = expiry epoch, credential = base64(HMAC-SHA1
// (secret, username))). No long-lived password ships in the bundle; the
// secret never leaves the relay host. Without TURN_AUTH_SECRET the
// relay mints nothing and clients run STUN-only (dev/LAN).

import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { createHmac, randomBytes } from 'node:crypto'
import { WebSocket } from 'ws'
import { startRelay } from '../helpers/relay'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8797)
const PLAIN_PORT = workerPort(8798)
const SECRET = randomBytes(32).toString('hex')

let relay: ChildProcess

test.beforeAll(async () => {
  relay = await startRelay(PORT, { TURN_AUTH_SECRET: SECRET })
})

test.afterAll(() => relay?.kill())

function call<T>(page: Page, fn: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([f, a]) => {
      const h = (window as unknown as { __sync: Record<string, (...x: unknown[]) => Promise<unknown>> }).__sync
      return h[f](...a)
    },
    [fn, args] as [string, unknown[]],
  ) as Promise<T>
}

async function openHarness(page: Page): Promise<void> {
  await page.goto('/e2e/SYNC-TEST.html')
  // The harness is a module script: its imports land after `load`.
  await page.waitForFunction('window.__sync != null')
}

test('relay mints short-lived TURN credentials, refreshed per heartbeat (P0-4)', async ({ page }) => {
  await openHarness(page)
  await call(page, 'connectSignal', `ws://127.0.0.1:${PORT}`, 'dev-turn', ['room-x'])

  // A lone device farms nothing — no credential while it is alone
  // in the room (rooms are strings an attacker can invent).
  await page.waitForTimeout(2_000)
  expect(await call(page, 'signalTurn')).toBeNull()

  // A peer joins the room: from now on the relay mints for its members.
  const peer = new WebSocket(`ws://127.0.0.1:${PORT}`)
  await new Promise<void>((resolve) => peer.on('open', () => resolve()))
  peer.send(JSON.stringify({ type: 'presence', deviceId: 'dev-peer', rooms: ['room-x'] }))

  // The first mint rides the next presence reply (~10 s heartbeat):
  // poll, do not race the round-trip.
  let turn: { username: string; credential: string; expires: number } | null = null
  await expect.poll(async () => {
    turn = await call<{ username: string; credential: string; expires: number } | null>(page, 'signalTurn')
    return turn
  }, { timeout: 30_000 }).not.toBeNull()
  // Username IS the expiry epoch, ~5 minutes out…
  const ttl = Number(turn!.username) - Date.now() / 1000
  expect(ttl).toBeGreaterThan(240)
  expect(ttl).toBeLessThan(360)
  expect(turn!.expires).toBe(Number(turn!.username))
  // …and the credential is the RFC 8489 HMAC under the relay's secret.
  expect(turn!.credential).toBe(createHmac('sha1', SECRET).update(turn!.username).digest('base64'))

  // A second presence heartbeat (client-side, ~10 s) re-mints: the
  // expiry moves forward. Poll — headless page timers run slow under
  // full-suite load, and a fixed wait would flake.
  const first = Number(turn!.username)
  let again: { username: string; credential: string } | null = null
  await expect.poll(async () => {
    const t = await call<{ username: string; credential: string } | null>(page, 'signalTurn')
    if (t && Number(t.username) > first) again = t
    return again
  }, { timeout: 30_000 }).not.toBeNull()
  expect(again!.credential).toBe(createHmac('sha1', SECRET).update(again!.username).digest('base64'))

  await call(page, 'closeSignal')
  peer.close()
})

test('without a secret the relay mints nothing (STUN-only clients)', async ({ page }) => {
  const plain = await startRelay(PLAIN_PORT)
  try {
    await openHarness(page)
    await call(page, 'connectSignal', `ws://127.0.0.1:${PLAIN_PORT}`, 'dev-turn', ['room-x'])
    // Give the first presence reply (roster) plenty of time to land —
    // a minting relay would have delivered its credential with it.
    await page.waitForTimeout(2_000)
    expect(await call(page, 'signalTurn')).toBeNull()
    await call(page, 'closeSignal')
  } finally {
    plain.kill()
  }
})
