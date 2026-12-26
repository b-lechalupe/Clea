// One picker: ChoiceField opens the chat's Menu with the chat's ModelList
// for models — no second popover implementation. The choice field's desktop
// popover (ChoiceField.vue, mockup .pop.pk — settings / project-settings
// `openPick`). Found in production: with many models the list opened upward OFF the
// screen (its height was measured before max-height applied), so the search
// field could not be seen, and its width was measured before min-width, so
// it did not line up with the field. As the mockup: min-width = the field's
// width (≥ 220 px), max-height clamped to the room left, THEN measured and
// placed — below when it fits, otherwise above — its right edge on the
// field's right edge, always inside the window.
import { test, expect, type ChildProcess, type Page, type Locator } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8813)
const DESKTOP = { width: 1280, height: 844 }

let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT, { MANY_MODELS: '12' }) })
test.afterAll(() => stub?.kill())

async function checkPopover(page: Page, trigger: Locator) {
  await trigger.click()
  const panel = page.locator('.menu-panel')
  await expect(panel).toBeVisible()
  await expect(page.getByTestId('model-filter')).toBeVisible() // > 8 options: the search is there
  const t = (await trigger.boundingBox())!
  const p = (await panel.boundingBox())!
  const vp = page.viewportSize()!
  expect(p.y, 'top inside the window').toBeGreaterThanOrEqual(0)
  expect(p.y + p.height, 'bottom inside the window').toBeLessThanOrEqual(vp.height)
  expect(p.x, 'left inside the window').toBeGreaterThanOrEqual(0)
  expect(p.x + p.width, 'right inside the window').toBeLessThanOrEqual(vp.width)
  expect(p.width, 'at least as wide as the field').toBeGreaterThanOrEqual(Math.floor(t.width))
  expect(Math.abs(p.x + p.width - (t.x + t.width)), 'right edges aligned').toBeLessThanOrEqual(1)
  const below = p.y >= t.y + t.height
  const above = p.y + p.height <= t.y
  expect(below || above, 'never over the field').toBe(true)
  const f = (await page.getByTestId('model-filter').boundingBox())!
  expect(f.y, 'the search field is on screen').toBeGreaterThanOrEqual(0)
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
}

test('general settings: the model list (low on the page) opens on screen, search visible', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-model').click()
  await checkPopover(page, page.getByTestId('settings-chat-model').getByTestId('choice-trigger'))
})

test('project settings: the model list (high on the page) opens on screen, search visible', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await page.getByTestId('project-gear').first().click()
  await checkPopover(page, page.getByTestId('settings-model').getByTestId('choice-trigger'))
})

test('the search stays pinned while the list scrolls', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-model').click()
  const trigger = page.getByTestId('settings-chat-model').getByTestId('choice-trigger')
  await trigger.click()
  const panel = page.locator('.menu-panel')
  await expect(panel).toBeVisible()
  const filter = page.getByTestId('model-filter')
  await expect(filter).toBeVisible()
  expect(await panel.evaluate((el) => el.scrollHeight > el.clientHeight), 'the list overflows the panel').toBe(true)
  const before = (await filter.boundingBox())!
  await panel.evaluate((el) => { el.scrollTop = el.scrollHeight })
  await expect(filter).toBeVisible()
  const after = (await filter.boundingBox())!
  expect(Math.abs(after.y - before.y), 'the search does not move while scrolling').toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
})

test('a short window: the list shrinks to fit, never off screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 })
  await completeOnboarding(page, PORT)
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-model').click()
  await checkPopover(page, page.getByTestId('settings-chat-model').getByTestId('choice-trigger'))
})
