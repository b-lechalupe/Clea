// Mobile checks: the composer fits a narrow screen and the "+" button
// is the single door to advanced options (model included).
//
// Regression background: the old native <select> next to the textarea made
// the composer row wider than a phone screen. The model now lives in the
// "+" menu, so the input keeps the full width.
import { test, expect, type ChildProcess } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8765)

// Phone-sized context for the whole file (touch + mobile UA metrics).
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

let stub: ChildProcess

test.beforeAll(async () => {
  stub = await startStub(PORT, { MANY_MODELS: '1' }) // a second chat model to switch to
})

test.afterAll(() => stub?.kill())

// The composer hides behind the keyboard: we cannot raise a real
// keyboard headless, so the two halves of the fix are checked directly — the
// viewport hint for Chromium/Android, and the visualViewport tracking that
// iOS needs.
test('the app height follows the visual viewport', async ({ page }) => {
  await page.goto('/')
  const meta = await page.locator('meta[name="viewport"]').getAttribute('content')
  expect(meta).toContain('interactive-widget=resizes-content')
  expect(meta).toContain('viewport-fit=cover') // for the safe-area insets

  await completeOnboarding(page, PORT)
  const h = await page.evaluate(() => ({
    app: document.querySelector('.app')!.getBoundingClientRect().height,
    vv: window.visualViewport!.height,
    var: document.documentElement.style.getPropertyValue('--app-h'),
  }))
  expect(h.var).toMatch(/^\d+px$/)
  expect(Math.abs(h.app - h.vv)).toBeLessThanOrEqual(2)
})

// A side effect: pinch-zoom shrinks the visual viewport too, and
// the app must NOT resize to the zoomed area. Headless Chromium cannot
// pinch, so the scale is faked and the resize event is fired.
test('pinch-zoom does not resize the app', async ({ page }) => {
  await page.goto('/')
  await completeOnboarding(page, PORT)
  const before = await page.evaluate(() => document.documentElement.style.getPropertyValue('--app-h'))
  const zoomed = await page.evaluate(() => {
    const vv = window.visualViewport!
    Object.defineProperty(vv, 'scale', { value: 2, configurable: true })
    Object.defineProperty(vv, 'height', { value: 400, configurable: true })
    vv.dispatchEvent(new Event('resize'))
    return document.documentElement.style.getPropertyValue('--app-h')
  })
  expect(zoomed).toBe(before)

  // Back to scale 1 with a keyboard-height viewport: the app does follow it.
  const back = await page.evaluate(() => {
    const vv = window.visualViewport!
    Object.defineProperty(vv, 'scale', { value: 1, configurable: true })
    Object.defineProperty(vv, 'height', { value: 500, configurable: true })
    vv.dispatchEvent(new Event('resize'))
    return document.documentElement.style.getPropertyValue('--app-h')
  })
  expect(back).toBe('500px')
})

// A long draft used to grow the textarea without limit and push the
// send/+ row out of the screen. field-sizing (or the JS fallback) caps it.
test('a long draft keeps the composer inside the screen', async ({ page }) => {
  await completeOnboarding(page, PORT)
  const ta = page.getByTestId('composer-input')
  await ta.focus()
  await ta.fill(Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n'))
  const taH = await ta.evaluate((el) => el.getBoundingClientRect().height)
  expect(taH).toBeGreaterThan(24) // it does grow
  expect(taH).toBeLessThanOrEqual(190) // but is capped
  const zone = await page.locator('.composer-zone').boundingBox()
  expect(zone.y + zone.height).toBeLessThanOrEqual(844) // nothing hangs off the phone
})

// On a phone the avatar column plus 22px of list padding was a fifth of
// the screen. Since the chat redesign the mockup keeps
// 24px at every width — the task boxes hang in that indent — and the
// avatar column is gone. The guard pins the .clea-prose indent
// (1.4em of the 17px body) at every width.
test('markdown lists keep the mockup indent on a phone (P3, C1)', async ({ page }) => {
  await page.goto('/')
  const pad = await page.evaluate(() => {
    const wrap = document.createElement('div')
    wrap.className = 'markdown clea-prose'
    const ul = document.createElement('ul')
    wrap.appendChild(ul)
    document.body.appendChild(wrap)
    const p = getComputedStyle(ul).paddingLeft
    wrap.remove()
    return p
  })
  expect(pad).toBe('23.8px')
})

test('composer fits the screen; the model pill opens the model menu (E2 cascade)', async ({ page }) => {
  await completeOnboarding(page, PORT)
  // No click needed: the app opens directly on a fresh conversation.

  // The original bug: the composer row overflowed the 390px screen.
  const inputBox = await page.getByTestId('composer-input').boundingBox()
  expect(inputBox.x + inputBox.width).toBeLessThanOrEqual(390)
  const docWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(docWidth).toBeLessThanOrEqual(390)

  // v1: the "+" is gone — the composer carries the model pill at every
  // size, 44px tall on mobile (bars). The pill names the model
  // it opens.
  const pill = page.getByTestId('model-trigger')
  await expect(pill).toBeVisible()
  await expect(pill).toContainText('Stub Chat')
  expect((await pill.boundingBox()).height).toBeGreaterThanOrEqual(44)

  // The pill opens the model menu.
  await pill.click()
  const option = page.getByTestId('model-option-stub-model-1')
  await expect(option).toBeVisible()

  // Pick it: the menu closes and the choice cascades to the project.
  await option.click()
  await expect(option).toHaveCount(0)

  // A fresh conversation inherits the choice: the check moved.
  await page.getByTestId('menu-btn').click()
  await page.getByTestId('new-conversation').click()
  await pill.click()
  await expect(page.getByTestId('model-option-stub-model-1')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('model-option-stub-chat-model')).toHaveAttribute('aria-checked', 'false')
})
