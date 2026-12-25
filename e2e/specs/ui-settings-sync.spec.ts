// The Sync section of settings.html
// ([data-sec="sync"]).
//   * Lead line, then the card: a mode segment (Off / Self-hosted /
//     Managed) and, for Self-hosted, this device's relay / STUN / TURN.
//     The flow line says what leaves and to whom ("Encrypted data →
//     <relay host>"), or what is wrong (relay needed, unreachable, a
//     relay refusal). The QR is gated on a usable relay.
//   * "Devices": this device (its sync state, or "Not paired"), each paired
//     device (online now, or the pairing date) with Unpair, then the action
//     rows "Show a code" / "Scan a code" / "Sync now".
//   * The notes: nothing to type on the other device; what the devices
//     share (keys and non-local addresses); the open-tab limit; then the
//     diagnostics, folded.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, completeOnboarding, reloadSettled } from '../helpers/stub'
import { workerPort } from '../helpers/ports'
import { fakeRelay } from '../helpers/fake-relay'
import { openMockup, styleDiff, blurBoth, BOX, DEFAULT, TEXT } from '../helpers/style-compare'

const PORT = workerPort(8810)
const DESKTOP = { width: 1280, height: 844 }

let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())
// "Show a code" connects at once: without this, the Managed test calls
// the production relay.
test.beforeEach(({ page }) => fakeRelay(page))

async function openSync(page: Page) {
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-sync').click()
  await expect(page.getByTestId('settings-title')).toHaveText('Sync')
}
async function start(page: Page) {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await openSync(page)
}
/** A paired device, as pairing.ts stores it. */
async function seedPairing(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    const open = indexedDB.open('clea')
    open.onsuccess = () => {
      const tx = open.result.transaction('pairings', 'readwrite')
      tx.objectStore('pairings').put({ peerDeviceId: 'peer-1', peerName: 'Clea-3F9A', psk: 'a'.repeat(64), room: 'room-1', pairedAt: Date.UTC(2026, 10, 3) })
      tx.oncomplete = () => { open.result.close(); resolve() }
    }
  }))
}
const sec = (page: Page) => page.getByTestId('sync-section')

test('not paired: lead, flow line, this device, the actions, the notes', async ({ page }) => {
  await start(page)
  await expect(sec(page).locator('.lead')).toHaveText('Find your conversations, wiki and projects on all your devices, end-to-end encrypted.')
  const card = page.getByTestId('sync-card')
  // Default: Off — no server fields, nothing leaves this device, and
  // no QR can be shown without a relay.
  await expect(card.getByRole('radio')).toHaveCount(3)
  await expect(card.getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true')
  await expect(card.locator('input')).toHaveCount(0)
  await expect(page.getByTestId('sync-state')).toContainText('Nothing leaves this device.')
  await expect(page.getByTestId('sync-add-device')).toBeDisabled()
  // Managed names Clea's own servers and re-enables the QR — but
  // first, the disclosure: the draft keeps Off until "Turn on".
  await card.getByRole('radio', { name: 'Managed' }).click()
  await expect(card.getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('.disc')).toContainText('Conversations, wiki and projects, end-to-end encrypted.')
  await page.getByTestId('sync-disc-ok').click()
  await expect(page.getByTestId('sync-managed-note')).toBeVisible()
  await expect(page.getByTestId('sync-add-device')).toBeEnabled()
  await expect(sec(page).locator('.grp-t')).toHaveText('Devices')
  const devices = page.getByTestId('sync-devices')
  await expect(devices.locator('.row').first().locator('b')).toHaveText('This device')
  await expect(page.getByTestId('sync-none')).toHaveText('Not paired')
  await expect(page.getByTestId('sync-add-device')).toHaveText('Show a code')
  await expect(page.getByTestId('sync-scan')).toHaveText('Scan a code')
  await expect(page.getByTestId('sync-now')).toHaveText('Sync now')
  await expect(sec(page).locator('.note')).toHaveText([
    'Clea’s relay and TURN servers (clea.space-pancake.net). Signaling only passes connection setup; your data never goes through it.',
    'Nothing to type on the other device: the code is enough.',
    'Your devices also share the API keys and the addresses of your servers, except local addresses (localhost). Each keeps the address that works for it.',
    'Sync only runs while this tab is open — phones cut it as soon as the page is hidden or locked.',
  ])
  await expect(page.getByTestId('sync-diag')).not.toHaveAttribute('open', '')
  await expect(page.getByTestId('settings-nav-sync').locator('em')).toHaveText('Off')
})

test('paired: the device row with its date and Unpair; the status line counts the devices', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await seedPairing(page)
  await reloadSettled(page)
  await openSync(page)
  const row = page.getByTestId('sync-device')
  await expect(row).toHaveCount(1)
  await expect(row.locator('b')).toHaveText('Clea-3F9A')
  await expect(row.locator('small')).toHaveText('Paired on 03/11/2026') // the app's locale (en-GB), not the browser's
  await expect(page.getByTestId('settings-nav-sync').locator('em')).toHaveText('2 devices')
  await expect(page.getByTestId('sync-none')).toHaveCount(0)
  await row.getByTestId('sync-unpair').click()
  await expect(page.getByTestId('modal')).toContainText('Unpair “Clea-3F9A”?')
  await page.getByTestId('modal-confirm').click()
  await expect(page.getByTestId('sync-device')).toHaveCount(0)
  await expect(page.getByTestId('sync-none')).toBeVisible()
  // Pairing acts at once: nothing waits for Save.
  await expect(page.getByTestId('settings-leave')).toBeVisible()
})

test('disclosure: first Self-hosted choice asks, "Not now" keeps Off, accepted modes switch at once', async ({ page }) => {
  await start(page)
  const card = page.getByTestId('sync-card')
  await card.getByRole('radio', { name: 'Self-hosted' }).click()
  await expect(page.getByTestId('sync-disc-no')).toBeVisible()
  await expect(page.locator('.disc')).toContainText('Your relay. It reads nothing, but sees which devices exchange and when.')
  await expect(page.getByTestId('sync-relay')).toHaveCount(0)
  await page.getByTestId('sync-disc-no').click()
  await expect(card.getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true')
  // Asked again: a refusal does not accept.
  await card.getByRole('radio', { name: 'Self-hosted' }).click()
  await page.getByTestId('sync-disc-ok').click()
  await expect(page.getByTestId('sync-relay')).toBeVisible()
  // Accepted now: Off → Self-hosted switches at once, and Details
  // reopens the facts for reading (Close only).
  await card.getByRole('radio', { name: 'Off' }).click()
  await card.getByRole('radio', { name: 'Self-hosted' }).click()
  await expect(page.getByTestId('sync-relay')).toBeVisible()
  await page.getByTestId('sync-details').click()
  await expect(page.locator('.disc')).toContainText('Data and privacy')
  await expect(page.getByTestId('sync-disc-close')).toBeVisible()
  await page.getByTestId('sync-disc-close').click()
})

test('disclosure on a phone is the bottom sheet, and confirming opens the fields', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await completeOnboarding(page, PORT)
  const menu = page.getByTestId('menu-btn')
  if (await menu.isVisible()) await menu.click()
  await openSync(page)
  await page.getByTestId('sync-mode').getByRole('radio', { name: 'Self-hosted' }).click()
  await expect(page.getByTestId('sync-disclosure')).toBeVisible()
  await expect(page.getByTestId('modal')).toContainText('Your relay. It reads nothing, but sees which devices exchange and when.')
  await page.getByTestId('modal-confirm').click()
  await expect(page.getByTestId('sync-relay')).toBeVisible()
})

test('self-hosted: relay / STUN / TURN fields, validation, and Save persists them', async ({ page }) => {
  await start(page)
  const card = page.getByTestId('sync-card')
  await card.getByRole('radio', { name: 'Self-hosted' }).click()
  await page.getByTestId('sync-disc-ok').click()
  await expect(page.getByTestId('sync-relay')).toBeVisible()
  await expect(page.getByTestId('sync-stun')).toBeVisible()
  await expect(page.getByTestId('sync-turn')).toBeVisible()
  // Empty relay: the flow line warns and the QR stays gated.
  await expect(page.getByTestId('sync-state')).toContainText('Relay address needed')
  await expect(page.getByTestId('sync-add-device')).toBeDisabled()
  await page.getByTestId('sync-relay').fill('wss://relay.home:1443')
  await expect(page.getByTestId('sync-relay-error')).toHaveCount(0)
  await expect(page.getByTestId('sync-add-device')).toBeEnabled()
  // A malformed STUN scheme is flagged, not silently saved.
  await page.getByTestId('sync-stun').fill('http://stun.home')
  await expect(page.getByTestId('sync-stun-error')).toBeVisible()
  await page.getByTestId('sync-stun').fill('stun:stun.home:3478')
  await page.getByTestId('sync-turn').fill('turn:turn.home:3478')
  await page.getByTestId('save-settings').click()
  // Saved and closed; reopening shows the persisted addresses.
  await openSync(page)
  await expect(page.getByTestId('sync-relay')).toHaveValue('wss://relay.home:1443')
  await expect(page.getByTestId('sync-stun')).toHaveValue('stun:stun.home:3478')
  await expect(page.getByTestId('sync-turn')).toHaveValue('turn:turn.home:3478')
})

test('the actions still open the pairing dialogs', async ({ page }) => {
  await start(page)
  await page.getByTestId('sync-mode').getByRole('radio', { name: 'Managed' }).click()
  await page.getByTestId('sync-disc-ok').click()
  await page.getByTestId('sync-add-device').click()
  await expect(page.getByTestId('sync-qr')).toBeVisible()
  await page.getByTestId('modal-confirm').click()
  await page.getByTestId('sync-scan').click()
  await expect(page.getByTestId('modal')).toBeVisible()
})

async function mockSync(context: BrowserContext) {
  const m = await openMockup(context, 'settings.html', DESKTOP)
  await m.locator('#btnSet').click()
  await m.locator('.nav-item[data-go="sync"]').click()
  await expect(m.locator('#devs')).toBeVisible()
  return m
}

test('style vs settings.html: lead, card, devices, action rows, notes', async ({ page, context }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await openSync(page)
  const m = await mockSync(context)
  await blurBoth(page, m)
  await page.mouse.move(1, 1)
  await m.mouse.move(1, 1)
  const ms = m.locator('[data-sec="sync"]')
  const diffs: string[] = []
  for (const [a, b, name, props] of [
    [sec(page).locator('.lead'), ms.locator('.lead'), 'lead', [...TEXT, 'margin-top', 'margin-bottom']],
    [page.getByTestId('sync-card'), m.locator('[data-card="sync"]'), 'card', [...BOX, 'width']],
    [page.getByTestId('sync-state'), m.locator('[data-flow="sync"]'), 'flow line', DEFAULT],
    [sec(page).locator('.grp-t'), ms.locator('.grp-t'), 'group title', [...TEXT, 'margin-top', 'margin-bottom', 'padding-left']],
    [page.getByTestId('sync-devices'), m.locator('#devs'), 'devices group', BOX],
    [page.getByTestId('sync-devices').locator('.row').first(), m.locator('#devs .row').first(), 'this device row', [...BOX, 'min-height']],
    [page.getByTestId('sync-devices').locator('.row').first().locator('b'), m.locator('#devs .row b').first(), 'device name', TEXT],
    [page.getByTestId('sync-none'), m.locator('#devs .row small').first(), 'device state', TEXT],
    [page.getByTestId('sync-scan'), m.locator('#btnScan'), 'action row', [...DEFAULT, 'min-height']],
    [sec(page).locator('.note').first(), ms.locator('.note').first(), 'note', [...TEXT, 'margin-top', 'padding-left']],
  ] as const) {
    for (const d of await styleDiff(a.first(), b.first(), [...props])) diffs.push(`${name} — ${d}`)
  }
  // Self-hosted: the disclosure first, then the pane — both lockstep.
  await page.getByTestId('sync-mode').getByRole('radio', { name: 'Self-hosted' }).click()
  await m.locator('[data-seg="sync"] button[data-v="self"]').click()
  for (const [a, b, name, props] of [
    [page.locator('.disc'), m.locator('[data-card="sync"] .disc'), 'disclosure', BOX],
    [page.locator('.disc h3'), m.locator('[data-card="sync"] .disc h3'), 'disclosure title', TEXT],
    [page.locator('.disc dd').first(), m.locator('[data-card="sync"] .disc dd').first(), 'disclosure fact', TEXT],
  ] as const) {
    for (const d of await styleDiff(a.first(), b.first(), [...props])) diffs.push(`${name} — ${d}`)
  }
  await page.getByTestId('sync-disc-ok').click()
  await m.locator('[data-card="sync"] .disc [data-ok]').click()
  for (const [a, b, name, props] of [
    [page.getByTestId('sync-relay').locator('..'), m.locator('#syncRelay').locator('..'), 'relay row', [...BOX, 'min-height']],
    [page.getByTestId('sync-relay').locator('..').locator('label'), m.locator('#syncRelay').locator('..').locator('label'), 'relay label', TEXT],
    [page.getByTestId('sync-relay'), m.locator('#syncRelay'), 'relay input', [...BOX, 'min-height']],
    [page.getByTestId('sync-turn').locator('..').locator('.hint'), m.locator('#syncTurn').locator('..').locator('.hint'), 'turn hint', TEXT],
  ] as const) {
    for (const d of await styleDiff(a.first(), b.first(), [...props])) diffs.push(`${name} — ${d}`)
  }
  expect(diffs, 'computed styles that differ from the mockup').toEqual([])
})
