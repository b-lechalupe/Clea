// The sync servers chosen in Settings, seen from the relay's side: which
// address the app connects to, and when it lets go.
//   * Off means no connection, even when it is chosen while the service is
//     still connecting; so does a new address mean the new relay only.
//   * An update never turns the sync off: a device paired before the servers
//     were a setting keeps what it used: the relay at /signal on the app's
//     address, and Clea's STUN and TURN (without them, two networks never meet).
//   * A relay that was down is tried again by "Show a code".
//   * "Show a code" acts at once, like the pairing itself: what it saved is
//     no longer a pending change, so there is nothing to cancel.
//   * The flow line does not judge a relay the app has not tried yet.
// The relay is a fake (helpers/fake-relay.ts): nothing leaves the page.
import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub } from '../helpers/stub'
import { seedApp } from '../helpers/seed'
import { workerPort } from '../helpers/ports'
import { fakeRelay, failRelay, releaseRelay, triedRelays, openRelays, liveRelays } from '../helpers/fake-relay'

const PORT = workerPort(8820)
const OLD = 'wss://old.home'
const NEW = 'wss://new.home'

let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

const servers = (patch: Record<string, unknown> = {}) => ({
  sync: { mode: 'off', relayUrl: '', stunUrl: '', turnUrl: '', accepted: ['self', 'managed'], ...patch },
})
const seed = (page: Page, settings?: Record<string, unknown>) =>
  seedApp(page, '/', PORT, { active: 'root', projects: 1, settings })

async function openSync(page: Page): Promise<void> {
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-sync').click()
}
/** Save, and wait for the panel to close: the service has its new servers. */
async function save(page: Page): Promise<void> {
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings-title')).toHaveCount(0)
}
const mode = (page: Page, name: string) => page.getByTestId('sync-mode').getByRole('radio', { name })

async function seedPairing(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    const open = indexedDB.open('clea')
    open.onsuccess = () => {
      const tx = open.result.transaction('pairings', 'readwrite')
      tx.objectStore('pairings').put({ peerDeviceId: 'peer-1', peerName: 'Clea-3F9A', psk: 'a'.repeat(64), room: 'room-1', pairedAt: Date.UTC(2026, 10, 3) })
      tx.oncomplete = () => { open.result.close(); resolve() }
    }
  }))
}
/** Reload, and leave the service the time to start (or not). */
async function boot(page: Page): Promise<void> {
  await page.reload()
  await page.getByTestId('composer-input').waitFor()
  await page.waitForTimeout(500)
}

test.describe('a change while the service is connecting', () => {
  test.beforeEach(async ({ page }) => {
    await fakeRelay(page, { hold: true })
    await seed(page, servers({ mode: 'self', relayUrl: OLD }))
    await expect.poll(() => triedRelays(page)).toEqual([OLD])
    await openSync(page)
  })

  test('Off: the connection under way is dropped, not kept', async ({ page }) => {
    await mode(page, 'Off').click()
    await save(page)
    await releaseRelay(page)
    await page.waitForTimeout(500) // a connection that wrongly survives is up by now
    expect(await openRelays(page)).toEqual([])
  })

  test('Off, and the relay never answers: the attempt is closed, not forgotten', async ({ page }) => {
    await mode(page, 'Off').click()
    await save(page)
    // The service stops waiting after 5 s. A socket left behind would still
    // open later, and announce this device in spite of Off.
    await expect.poll(() => liveRelays(page), { timeout: 8000 }).toEqual([])
  })

  test('the relay was down: "Show a code" tries it again', async ({ page }) => {
    await failRelay(page)
    await expect(page.getByTestId('sync-state')).toContainText('unreachable')
    await page.getByTestId('sync-add-device').click()
    await expect(page.getByTestId('sync-qr')).toBeVisible()
    await expect.poll(() => openRelays(page)).toEqual([OLD])
  })

  test('another relay: the app ends up on the new one, and only there', async ({ page }) => {
    await page.getByTestId('sync-relay').fill(NEW)
    await save(page)
    await releaseRelay(page)
    await expect.poll(() => openRelays(page)).toEqual([NEW])
  })
})

test.describe('once connected', () => {
  test.beforeEach(async ({ page }) => {
    await fakeRelay(page)
    await seed(page, servers({ mode: 'self', relayUrl: OLD }))
    await expect.poll(() => openRelays(page)).toEqual([OLD])
    await openSync(page)
  })

  test('Off closes the connection', async ({ page }) => {
    await mode(page, 'Off').click()
    await save(page)
    await expect.poll(() => openRelays(page)).toEqual([])
  })

  test('another relay replaces the first', async ({ page }) => {
    await page.getByTestId('sync-relay').fill(NEW)
    await save(page)
    await expect.poll(() => openRelays(page)).toEqual([NEW])
  })
})

test.describe('updating from a version without this setting', () => {
  test('a paired device keeps syncing, through the servers it used', async ({ page }) => {
    await fakeRelay(page)
    await seed(page) // stored settings with no `sync`
    await seedPairing(page)
    await boot(page)
    const own = await page.evaluate(() => `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/signal`)
    await expect.poll(() => openRelays(page)).toEqual([own])
    await openSync(page)
    await expect(mode(page, 'Off')).toHaveAttribute('aria-checked', 'false')
    await expect(page.getByTestId('sync-stun')).toHaveValue('stun:clea.space-pancake.net:3478')
    await expect(page.getByTestId('sync-turn')).toHaveValue('turn:clea.space-pancake.net:3478')
  })

  test('a device that was never paired stays off', async ({ page }) => {
    await fakeRelay(page)
    await seed(page)
    await boot(page)
    expect(await triedRelays(page)).toEqual([])
  })

  test('Off chosen by the user stays off, paired or not', async ({ page }) => {
    await fakeRelay(page)
    await seed(page, servers())
    await seedPairing(page)
    await boot(page)
    expect(await triedRelays(page)).toEqual([])
  })
})

test.describe('the unsaved relay', () => {
  test.beforeEach(async ({ page }) => {
    await fakeRelay(page)
    await seed(page, servers())
    await openSync(page)
    await mode(page, 'Self-hosted').click()
    await page.getByTestId('sync-relay').fill(NEW)
  })

  test('the flow line names it, and does not call it unreachable', async ({ page }) => {
    await expect(page.getByTestId('sync-state')).toContainText('new.home')
    await expect(page.getByTestId('sync-state')).not.toContainText('unreachable')
    expect(await triedRelays(page), 'nothing is tried before Save').toEqual([])
  })

  test('"Show a code" saves it: no change is left to cancel', async ({ page }) => {
    await page.getByTestId('sync-add-device').click()
    await expect(page.getByTestId('sync-qr')).toBeVisible()
    await page.getByTestId('modal-confirm').click()
    await expect.poll(() => openRelays(page)).toEqual([NEW])
    await expect(page.getByTestId('settings-cancel')).toHaveCount(0)
    await page.getByTestId('settings-leave').click()
    await openSync(page)
    await expect(page.getByTestId('sync-relay')).toHaveValue(NEW)
  })
})

for (const bad of ['https://relay.home', 'ftp://relay.home']) {
  test(`a relay address in ${bad.split(':')[0]}: is refused on the spot`, async ({ page }) => {
    await fakeRelay(page)
    await seed(page, servers())
    await openSync(page)
    await mode(page, 'Self-hosted').click()
    await page.getByTestId('sync-relay').fill(bad)
    await expect(page.getByTestId('sync-relay-error')).toBeVisible()
    await expect(page.getByTestId('sync-add-device')).toBeDisabled()
  })
}
