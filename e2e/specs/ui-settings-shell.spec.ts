// The settings shell of settings.html.
//   * After the first run, the settings are a PANEL over the chat (.gs): on
//     a desktop a drawer 860 px wide over a scrim, the chat still drawn
//     behind; on a phone the whole screen. The first-run gate
//     (`settings-gate`) is unchanged and is not this panel.
//   * Six sections in three groups — General, Model / Web, Sync / Data,
//     Privacy — each nav item with its name and a one-line status. A desktop
//     opens on General; a phone opens on the list, a section slides over it,
//     its Back returns to the list.
//   * The footer is always there: "Back to chat" while nothing changed,
//     otherwise Cancel and Save, with "All saved" / "Unsaved changes".
//     Save and Cancel both return to the chat (toasts "Settings saved" /
//     "Changes discarded"). Closing with changes (X, Escape, scrim, phone
//     Back) asks first: Keep editing / Discard / Save.
// completeOnboarding runs the app in English; the FR wording is the
// mockup's.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'
import { openMockup, styleDiff, blurBoth, BOX, DEFAULT, SIZE, TEXT } from '../helpers/style-compare'

const PORT = workerPort(8803)
const DESKTOP = { width: 1280, height: 844 }
const MOBILE = { width: 390, height: 844 }

let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

async function openSettings(page: Page, size = DESKTOP) {
  await page.setViewportSize(size)
  await completeOnboarding(page, PORT)
  const menu = page.getByTestId('menu-btn')
  if (await menu.isVisible()) await menu.click()
  await page.getByTestId('open-settings').click()
  await expect(page.getByTestId('settings')).toBeVisible()
}
const nav = (page: Page, k: string) => page.getByTestId(`settings-nav-${k}`)

async function mockSettings(context: BrowserContext, size = DESKTOP) {
  const m = await openMockup(context, 'settings.html', size)
  await m.locator('#btnSet, #btnSetM').locator('visible=true').first().click()
  await expect(m.locator('#gs')).toBeVisible()
  return m
}

test('desktop: a drawer over the chat, six sections in three groups, General first', async ({ page }) => {
  await openSettings(page)
  const panel = page.getByTestId('settings')
  expect(Math.round((await panel.boundingBox())!.width)).toBe(860)
  await expect(page.getByTestId('settings-gate')).toHaveCount(0)
  await expect(page.getByTestId('composer-input')).toBeVisible() // the chat stays drawn behind
  const items = page.getByTestId('settings-nav').locator('[data-testid^="settings-nav-"]')
  await expect(items).toHaveCount(6)
  await expect(items.locator('b')).toHaveText(['General', 'Model', 'Web', 'Sync', 'Data', 'Privacy'])
  await expect(page.getByTestId('settings-nav').locator('.nav-group')).toHaveCount(3)
  await expect(nav(page, 'general')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByTestId('settings-title')).toHaveText('General')
  for (const k of ['general', 'model', 'web', 'sync', 'data', 'privacy']) await expect(nav(page, k).locator('em')).not.toBeEmpty()
})

test('a nav item shows its section: the fields of today move into it', async ({ page }) => {
  await openSettings(page)
  await nav(page, 'model').click()
  await expect(nav(page, 'model')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByTestId('settings-title')).toHaveText('Model')
  await expect(page.getByTestId('endpoint-url')).toBeVisible()
  await nav(page, 'web').click()
  await expect(page.getByTestId('web-search-card')).toBeVisible()
  await expect(page.getByTestId('endpoint-url')).toBeHidden()
  await nav(page, 'sync').click()
  await expect(page.getByTestId('sync-section')).toBeVisible()
  await nav(page, 'data').click()
  await expect(page.getByTestId('backup-section')).toBeVisible()
})

test('footer: Back to chat until something changes; Cancel discards and returns to the chat', async ({ page }) => {
  await openSettings(page)
  const foot = page.getByTestId('settings-foot')
  await expect(foot.getByTestId('settings-leave')).toHaveText('Back to chat')
  await expect(foot.getByTestId('settings-cancel')).toBeHidden()
  await expect(foot.getByTestId('save-settings')).toBeHidden()
  await expect(foot.getByTestId('settings-foot-text')).toHaveText('All saved')
  await nav(page, 'model').click()
  const before = await page.getByTestId('endpoint-url').inputValue()
  await page.getByTestId('endpoint-url').fill('http://other.example:1234')
  await expect(foot.getByTestId('settings-leave')).toBeHidden()
  await expect(foot.getByTestId('settings-foot-text')).toHaveText('Unsaved changes')
  await foot.getByTestId('settings-cancel').click()
  await expect(page.getByTestId('settings')).toBeHidden()
  await expect(page.getByTestId('toast').last()).toContainText('Changes discarded')
  await page.getByTestId('open-settings').click()
  await nav(page, 'model').click()
  await expect(page.getByTestId('endpoint-url')).toHaveValue(before)
})

test('Save persists and returns to the chat', async ({ page }) => {
  await openSettings(page)
  await nav(page, 'model').click()
  const url = page.getByTestId('endpoint-url')
  const value = await url.inputValue()
  await page.getByTestId('api-key').fill('sk-new-key')
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden({ timeout: 10_000 })
  await expect(page.getByTestId('toast').last()).toContainText('Settings saved')
  await page.getByTestId('open-settings').click()
  await nav(page, 'model').click()
  await expect(page.getByTestId('api-key')).toHaveValue('sk-new-key')
  await expect(url).toHaveValue(value)
})

test('closing with changes asks first: Keep editing, Discard', async ({ page }) => {
  await openSettings(page)
  await nav(page, 'model').click()
  await page.getByTestId('api-key').fill('sk-unsaved')
  await page.getByTestId('close-settings').click()
  const ask = page.getByTestId('modal')
  await expect(ask).toContainText('Save your changes?')
  await ask.getByRole('button', { name: 'Keep editing' }).click()
  await expect(page.getByTestId('settings')).toBeVisible()
  await expect(page.getByTestId('api-key')).toHaveValue('sk-unsaved')
  await page.keyboard.press('Escape')
  await expect(ask).toBeVisible()
  await ask.getByRole('button', { name: 'Discard' }).click()
  await expect(page.getByTestId('settings')).toBeHidden()
  await page.getByTestId('open-settings').click()
  await nav(page, 'model').click()
  await expect(page.getByTestId('api-key')).not.toHaveValue('sk-unsaved')
})

test('closing without changes needs no question (X and Escape)', async ({ page }) => {
  await openSettings(page)
  await page.getByTestId('close-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden()
  await expect(page.getByTestId('modal')).toHaveCount(0)
  await page.getByTestId('open-settings').click()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings')).toBeHidden()
})

test('phone: the list first; a section slides over it; Back returns to the list, then to the chat', async ({ page }) => {
  await openSettings(page, MOBILE)
  const panel = (await page.getByTestId('settings').boundingBox())!
  expect(Math.round(panel.width)).toBe(390)
  await expect(page.getByTestId('settings-nav')).toBeVisible()
  await expect(page.getByTestId('settings-title')).toBeHidden()
  await nav(page, 'sync').click()
  await expect(page.getByTestId('settings-title')).toHaveText('Sync')
  await expect(page.getByTestId('sync-section')).toBeVisible()
  await page.getByTestId('settings-back').click()
  await expect(page.getByTestId('settings-title')).toBeHidden()
  await expect(page.getByTestId('settings-nav')).toBeVisible()
  // The phone's Back: section → list → chat.
  await nav(page, 'data').click()
  await page.goBack()
  await expect(page.getByTestId('settings-nav')).toBeVisible()
  await expect(page.getByTestId('settings-title')).toBeHidden()
  await page.goBack()
  await expect(page.getByTestId('settings')).toBeHidden()
})

test('style vs settings.html (desktop): drawer, nav, header, footer', async ({ page, context }) => {
  await openSettings(page)
  const m = await mockSettings(context)
  await blurBoth(page, m)
  await page.mouse.move(1, 1)
  await m.mouse.move(1, 1)
  const diffs: string[] = []
  for (const [a, b, name, props] of [
    [page.getByTestId('settings'), m.locator('#gs'), 'panel', [...BOX, ...SIZE, 'background-color', 'box-shadow']],
    [page.getByTestId('settings-nav'), m.locator('#gsNav'), 'nav', [...BOX, 'background-color', 'width']],
    [nav(page, 'general'), m.locator('.nav-item[data-go="general"]'), 'nav item (current)', [...DEFAULT, 'background-color']],
    [nav(page, 'model'), m.locator('.nav-item[data-go="model"]'), 'nav item', [...DEFAULT, 'background-color']],
    [nav(page, 'model').locator('b'), m.locator('.nav-item[data-go="model"] b'), 'nav name', TEXT],
    [nav(page, 'model').locator('em'), m.locator('.nav-item[data-go="model"] em'), 'nav status', [...TEXT, 'color']],
    [page.getByTestId('settings-title'), m.locator('#secTitle'), 'section title', TEXT],
    [page.getByTestId('settings-foot'), m.locator('.gs-foot'), 'footer', [...BOX, 'background-color']],
    [page.getByTestId('settings-leave'), m.locator('#btnLeave'), 'Back to chat', DEFAULT],
  ] as const) {
    for (const d of await styleDiff(a.first(), b.first(), [...props])) diffs.push(`${name} — ${d}`)
  }
  expect(diffs, 'computed styles that differ from the mockup').toEqual([])
})

test('style vs settings.html (phone): list rows and the section header', async ({ page, context }) => {
  await openSettings(page, MOBILE)
  const m = await mockSettings(context, MOBILE)
  await blurBoth(page, m)
  const diffs: string[] = []
  for (const d of await styleDiff(nav(page, 'web'), m.locator('.nav-item[data-go="web"]'), [...DEFAULT, 'min-height'])) diffs.push(`nav item — ${d}`)
  await nav(page, 'web').click()
  await m.locator('.nav-item[data-go="web"]').click()
  for (const d of await styleDiff(page.getByTestId('settings-title'), m.locator('#secTitle'), TEXT)) diffs.push(`section title — ${d}`)
  for (const d of await styleDiff(page.getByTestId('settings-back'), m.locator('#btnBack'), [...BOX, ...SIZE])) diffs.push(`back — ${d}`)
  expect(diffs, 'computed styles that differ from the mockup').toEqual([])
})
