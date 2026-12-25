// Sync V2 — the branch navigator (mockup e2e/mockups/chat-branches.html).
//   * "‹ 2/3 ›" sits on the message's ACTION ROW (after the start of the
//     last answer, before Copy; after Copy/Edit on a question; after
//     "…" on a phone), and only when the message has siblings;
//   * on a hover device the other actions of older messages appear on
//     hover; the navigator stays visible;
//   * switching changes the shown path in memory only; reopening shows the
//     branch holding the newest message;
//   * no switching while an answer is written (buttons disabled).
import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub, completeOnboarding, reloadSettled } from '../helpers/stub'
import { workerPort } from '../helpers/ports'
import { openMockup, styleDiff, blurBoth, BOX, SIZE, TEXT } from '../helpers/style-compare'

const PORT = workerPort(8801)
const SLOW = workerPort(8802)
const DESKTOP = { width: 1280, height: 844 }
const MOBILE = { width: 390, height: 844 }

let stub: ChildProcess
let slow: ChildProcess
test.beforeAll(async () => {
  stub = await startStub(PORT)
  slow = await startStub(SLOW, { STREAM_DELAY_MS: '120' })
})
test.afterAll(() => { stub?.kill(); slow?.kill() })

async function ask(page: Page, q: string): Promise<void> {
  await page.getByTestId('composer-input').fill(q)
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('msg-assistant').last()).toHaveClass(/done/, { timeout: 15_000 })
  await expect(page.getByTestId('send-btn')).toBeVisible()
}

/** Two exchanges, then the FIRST answer regenerated: shown u1 a1'. */
async function regeneratedMiddle(page: Page, port = PORT): Promise<void> {
  await completeOnboarding(page, port)
  await page.getByTestId('new-conversation').click()
  await ask(page, 'First question')
  await ask(page, 'Second question')
  const first = page.getByTestId('msg-assistant').first()
  await first.hover()
  await first.getByTestId('regenerate').click()
  await expect(page.getByTestId('msg-assistant')).toHaveCount(1)
  await expect(first).toHaveClass(/done/, { timeout: 15_000 })
  await expect(page.getByTestId('send-btn')).toBeVisible()
}

const nav = (msg: ReturnType<Page['locator']>) => msg.getByTestId('versions')

test('regenerate a middle answer: "2/2" on it, the path ends there; ‹ brings the old branch back', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await regeneratedMiddle(page)
  const a1 = page.getByTestId('msg-assistant').first()
  await expect(nav(a1)).toHaveAttribute('aria-label', 'Version 2 of 2')
  await expect(nav(a1).locator('.bn')).toHaveText('2/2')
  await expect(page.getByTestId('msg-user')).toHaveCount(1)
  await expect(nav(a1).getByTestId('version-next')).toBeDisabled()

  await nav(a1).getByTestId('version-prev').click()
  await expect(nav(a1).locator('.bn')).toHaveText('1/2')
  await expect(page.getByTestId('msg-user')).toHaveCount(2)
  await expect(page.getByTestId('msg-user').last()).toContainText('Second question')
  await expect(nav(a1).getByTestId('version-prev')).toBeDisabled()
  // Focus stays on the navigator (the button that moved is disabled now).
  await expect(nav(a1).getByTestId('version-next')).toBeFocused()

  await nav(a1).getByTestId('version-next').click()
  await expect(nav(a1).locator('.bn')).toHaveText('2/2')
  await expect(page.getByTestId('msg-user')).toHaveCount(1)
})

test('edit a question: "2/2" on the question; ‹ shows the old question and its answer', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await page.getByTestId('new-conversation').click()
  await ask(page, 'First question')
  await ask(page, 'Second question')
  const u2 = page.getByTestId('msg-user').last()
  await u2.hover()
  await u2.getByTestId('edit-message').click()
  await page.getByTestId('edit-box').fill('Second question, rephrased')
  await page.getByTestId('edit-save').click()
  await expect(page.getByTestId('msg-assistant').last()).toContainText('rephrased', { timeout: 15_000 })
  await expect(page.getByTestId('send-btn')).toBeVisible()

  const q = page.getByTestId('msg-user').last()
  await expect(nav(q).locator('.bn')).toHaveText('2/2')
  await nav(q).getByTestId('version-prev').click()
  await expect(page.getByTestId('msg-user').last()).toContainText('Second question')
  await expect(page.getByTestId('msg-user').last()).not.toContainText('rephrased')
  await expect(page.getByTestId('msg-assistant').last()).toContainText('Second question"')
})

test('desktop order on the last answer: navigator, then Copy, Regenerate, "…" (kit 04: commands only)', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await regeneratedMiddle(page)
  const order = await page.getByTestId('msg-assistant').first().locator('.ma').evaluate((ma) =>
    [...ma.children].map((e) => e.getAttribute('data-testid') ?? e.className.split(' ')[0] ?? ''))
  expect(order.slice(0, 3)).toEqual(['versions', 'copy-message', 'regenerate'])
})

test('a message without siblings has no navigator', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await page.getByTestId('new-conversation').click()
  await ask(page, 'Only question')
  await expect(page.getByTestId('versions')).toHaveCount(0)
})

test('desktop: the navigator of an older message stays visible, its other actions appear on hover', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await page.getByTestId('new-conversation').click()
  await ask(page, 'First question')
  await ask(page, 'Second question')
  const first = page.getByTestId('msg-assistant').first()
  await first.hover()
  await first.getByTestId('regenerate').click()
  await expect(page.getByTestId('send-btn')).toBeVisible({ timeout: 15_000 })
  await nav(first).getByTestId('version-prev').click() // a1 is no longer the last answer
  await expect(page.getByTestId('msg-assistant')).toHaveCount(2)
  // The click left the focus in the navigator, and focus-within shows the
  // whole row (as in the mockup): drop it to see the resting state.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await page.mouse.move(5, 5)
  await expect(nav(first)).toHaveCSS('opacity', '1')
  await expect(first.getByTestId('copy-message')).toHaveCSS('opacity', '0')
  await first.hover()
  await expect(first.getByTestId('copy-message')).toHaveCSS('opacity', '1')
})

test('reopening shows the branch holding the newest message; switching is not remembered', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await regeneratedMiddle(page)
  const a1 = page.getByTestId('msg-assistant').first()
  await nav(a1).getByTestId('version-prev').click()
  await expect(page.getByTestId('msg-user')).toHaveCount(2)
  await reloadSettled(page)
  await page.getByTestId('conv-list').locator('[data-testid^="conv-"]').first().click()
  await expect(page.getByTestId('msg-user')).toHaveCount(1)
  await expect(nav(page.getByTestId('msg-assistant').first()).locator('.bn')).toHaveText('2/2')
})

test('no switching while an answer is written', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await regeneratedMiddle(page, SLOW)
  const a1 = page.getByTestId('msg-assistant').first()
  await page.getByTestId('composer-input').fill('A slow third question')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('stop-btn')).toBeVisible()
  await expect(nav(a1).getByTestId('version-prev')).toBeDisabled()
  await expect(page.getByTestId('send-btn')).toBeVisible({ timeout: 30_000 })
  await expect(nav(a1).getByTestId('version-prev')).toBeEnabled()
})

test('phone: the navigator follows "…" on a question', async ({ page }) => {
  await page.setViewportSize(MOBILE)
  await completeOnboarding(page, PORT) // the app opens on a fresh conversation (the sidebar is closed on a phone)
  await ask(page, 'First question')
  const u = page.getByTestId('msg-user').first()
  await u.getByTestId('user-more').click()
  await page.getByRole('menu').getByRole('menuitem', { name: 'Edit' }).click()
  await page.getByTestId('edit-box').fill('First question, again')
  await page.getByTestId('edit-save').click()
  await expect(page.getByTestId('send-btn')).toBeVisible({ timeout: 15_000 })
  const q = page.getByTestId('msg-user').first()
  const order = await q.locator('.ma').evaluate((ma) =>
    [...ma.querySelectorAll('[data-testid="user-more"], [data-testid="versions"]')].map((e) => e.getAttribute('data-testid')))
  expect(order).toEqual(['user-more', 'versions'])
})

test('style vs chat-branches.html: the navigator group, its count and its buttons', async ({ page, context }) => {
  await page.setViewportSize(DESKTOP)
  await regeneratedMiddle(page)
  const mock = await openMockup(context, 'chat-branches.html', DESKTOP)
  await blurBoth(page, mock)
  await page.mouse.move(5, 5)
  await mock.mouse.move(5, 5)
  const app = nav(page.getByTestId('msg-assistant').first())
  const m = mock.locator('.m.a .brn').first()
  const diffs: string[] = []
  for (const [a, b, name, props] of [
    [app, m, 'group', [...BOX, 'display', 'align-items']],
    [app.locator('.bn'), m.locator('.bn'), 'count', [...BOX, ...TEXT, 'min-width', 'text-align', 'color', 'font-variant-numeric']],
    [app.getByTestId('version-prev'), m.locator('[data-pv]'), 'prev button', [...BOX, ...SIZE]],
    [app.getByTestId('version-prev').locator('svg'), m.locator('[data-pv] svg'), 'prev icon', SIZE],
  ] as const) {
    for (const d of await styleDiff(a.first(), b.first(), [...props])) diffs.push(`${name} — ${d}`)
  }
  expect(diffs, 'computed styles that differ from the mockup').toEqual([])
})
