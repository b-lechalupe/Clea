// Auto-scroll while streaming.
//
// The thread sticks to the bottom only while the user is near it. Scrolling
// up mid-stream must NOT yank the user back down; a "jump to bottom" pill
// appears while detached and re-sticks on tap.
import { test, expect, type ChildProcess } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8771)

// (the mockup is the reference): a pasted
// message over 900 characters is folded to 250px, so the long question no
// longer makes the thread tall by itself. The stub answers ANSWER, a long
// multi-paragraph text: the thread is tall mid-stream because of the
// answer, as a real long answer would make it. Same chunking (5 chunks).
const ANSWER = ('lorem ipsum dolor sit amet '.repeat(20).trim() + '\n\n').repeat(15).trim()

let stub: ChildProcess

test.beforeAll(async () => {
  // Slow the stream so it is still going while the test scrolls around.
  stub = await startStub(PORT, { STREAM_DELAY_MS: '300', REPLY_TEXT: ANSWER })
})

test.afterAll(() => stub?.kill())

test('reading up mid-stream is not yanked back down; the pill re-sticks', async ({ page }) => {
  await completeOnboarding(page, PORT)

  // A long question => a long echoed answer (the thread becomes much
  // taller than the viewport, so "far from the bottom" is unambiguous).
  const long = ('lorem ipsum dolor sit amet ' .repeat(45)).trim()
  await page.getByTestId('new-conversation').click()
  const input = page.getByTestId('composer-input')
  await input.fill(long)
  await input.press('Enter')

  const sc = page.locator('div.chat-scroll')
  const assistant = page.getByTestId('msg-assistant').last()

  // Wait until enough of the answer has streamed to make the thread tall.
  await expect.poll(async () => {
    const text = (await assistant.textContent()) ?? ''
    const box = await sc.evaluate((el) => el.scrollHeight - el.clientHeight)
    return text.length > 500 && box > 400
  }, { timeout: 10_000 }).toBe(true)

  // Scroll to the top (the user wants to re-read the question) and let the
  // stream keep going: the thread must NOT be pulled back to the bottom.
  // A real wheel gesture: the app reads intent from input events, never
  // from a bare scrollTop write (layout clamps write scrollTop too).
  await sc.hover()
  await page.mouse.wheel(0, -5000)
  await page.waitForTimeout(600)
  expect(await sc.evaluate((el) => el.scrollTop)).toBeLessThan(300)

  // Detached => the "jump to bottom" pill is visible.
  const pill = page.getByTestId('jump-to-bottom')
  await expect(pill).toBeVisible()

  // Tap it: back to the bottom, stuck again, pill gone.
  await pill.click()
  expect(await sc.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(10)
  await expect(pill).toBeHidden()
})

test('a small upward scroll (below the stick margin) breaks the stick at once', async ({ page }) => {
  await completeOnboarding(page, PORT)

  const long = ('lorem ipsum dolor sit amet '.repeat(45)).trim()
  await page.getByTestId('new-conversation').click()
  const input = page.getByTestId('composer-input')
  await input.fill(long)
  await input.press('Enter')

  const sc = page.locator('div.chat-scroll')
  const assistant = page.getByTestId('msg-assistant').last()
  await expect.poll(async () => {
    const text = (await assistant.textContent()) ?? ''
    const box = await sc.evaluate((el) => el.scrollHeight - el.clientHeight)
    return text.length > 500 && box > 400
  }, { timeout: 10_000 }).toBe(true)

  // Scroll up by only 60 px — INSIDE the 150 px stick margin. Mobile
  // bug: with distance-based breaking, every arriving token re-snapped to
  // the bottom, so small touch deltas never got the user out. Now any
  // upward movement breaks the stick at once.
  await sc.hover()
  await page.mouse.wheel(0, -60)
  const pill = page.getByTestId('jump-to-bottom')
  await expect(pill).toBeVisible({ timeout: 5_000 })

  // And the position holds while the stream keeps appending: the thread
  // never pulls the user back down (distance only grows as content lands).
  await page.waitForTimeout(900)
  const dist = await sc.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
  expect(dist).toBeGreaterThanOrEqual(60)
})

test('keyboard scrolling up (PageUp on the thread) breaks the stick', async ({ page }) => {
  await completeOnboarding(page, PORT)

  const long = ('lorem ipsum dolor sit amet '.repeat(45)).trim()
  await page.getByTestId('new-conversation').click()
  const input = page.getByTestId('composer-input')
  await input.fill(long)
  await input.press('Enter')

  const sc = page.locator('div.chat-scroll')
  const assistant = page.getByTestId('msg-assistant').last()
  await expect.poll(async () => {
    const text = (await assistant.textContent()) ?? ''
    const box = await sc.evaluate((el) => el.scrollHeight - el.clientHeight)
    return text.length > 500 && box > 400
  }, { timeout: 10_000 }).toBe(true)

  // Click into the thread (gives it keyboard scroll focus), then PageUp:
  // no wheel/touch event — the scroll event during the key intent window
  // is what must break the stick.
  await assistant.click()
  await page.keyboard.press('PageUp')
  await expect(page.getByTestId('jump-to-bottom')).toBeVisible({ timeout: 5_000 })
  await page.waitForTimeout(900)
  const dist = await sc.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
  expect(dist).toBeGreaterThan(100)
})
