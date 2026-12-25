// (mobile rework) — the stick breaks on the user's INPUT, not on a
// scrollTop reading.
//
// Two failure modes of scrollTop-based detection, both covered here:
//   - missed scrolls: on Firefox Android the compositor (APZ) pans the
//     thread and the main thread's scrollTop / scroll events lag behind, so
//     the next token's snap overrode the pan — every token yanked. The specs
//     swallow every scroll event (capture-phase stopPropagation on an
//     ancestor) so the input events (wheel, touch) are the ONLY signal left;
//   - invented scrolls: a one-frame shrink of the thread after sending
//     clamps scrollTop; read as "scrolled up", it stopped following with no
//     input at all.
// The stub streams steady 200ms chunks so there are snap opportunities
// after every gesture.
import { test, expect, type ChildProcess } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8772)

let stub: ChildProcess

test.beforeAll(async () => {
  stub = await startStub(PORT, { STREAM_DELAY_MS: '200', REPLY_TEXT: ANSWER })
})

test.afterAll(() => stub?.kill())

const LONG = ('lorem ipsum dolor sit amet '.repeat(100)).trim()
// (the mockup is the reference): a pasted
// message over 900 characters is folded to 250px, so the long question no
// longer makes the thread tall by itself. The stub answers ANSWER, a long
// multi-paragraph text: the thread is tall mid-stream because of the
// answer, as a real long answer would make it. Same chunking (5 chunks).
const ANSWER = ('lorem ipsum dolor sit amet '.repeat(20).trim() + '\n\n').repeat(15).trim()

/**
 * Wait for the stream's MIDDLE: the thread is tall enough that "far from
 * the bottom" is unambiguous, and at least 60% of the answer is still to
 * come (several 200ms chunks left). `!done` alone is not enough: the last
 * content chunk and [DONE] are 200ms apart, so a poll in that gap would
 * leave no snap opportunities for the assertions that follow.
 */
async function waitMidStream(sc: import('@playwright/test').Locator): Promise<void> {
  await expect.poll(async () => {
    const state = await sc.evaluate((el) => {
      const a = el.querySelector('[data-testid="msg-assistant"]')
      return {
        text: a ? a.textContent?.length ?? 0 : 0,
        box: el.scrollHeight - el.clientHeight,
      }
    })
    return state.text > 500 && state.box > 400 && state.text < ANSWER.length * 0.4
  }, { timeout: 10_000 }).toBe(true)
}

test('a small wheel-up breaks the stick even when scroll events never arrive', async ({ page }) => {
  await completeOnboarding(page, PORT)

  // Swallow scroll events BEFORE anything streams: from now on the app can
  // only notice the user's scroll when it takes a snap.
  await page.evaluate(() => {
    document.addEventListener('scroll', (e) => e.stopPropagation(), true)
  })

  // A long question => a long echoed answer streamed in steady 200ms
  // chunks (LONG is long enough that "tall AND mid-stream" is a wide window
  // — with a short question the thread only gets tall in the final chunk).
  const long = LONG
  await page.getByTestId('new-conversation').click()
  const input = page.getByTestId('composer-input')
  await input.fill(long)
  await input.press('Enter')

  const sc = page.locator('div.chat-scroll')
  await waitMidStream(sc)

  // Wheel up by only 60px — INSIDE the 150px stick margin. The wheel
  // event itself carries the intent; no scroll event is needed.
  await sc.hover()
  await page.mouse.wheel(0, -60)

  const pill = page.getByTestId('jump-to-bottom')
  await expect(pill).toBeVisible({ timeout: 5_000 })

  // And the position holds while the stream keeps appending: the thread
  // never pulls the user back down.
  await page.waitForTimeout(600)
  const pos = await sc.evaluate((el) => ({
    top: el.scrollTop,
    dist: el.scrollHeight - el.scrollTop - el.clientHeight,
  }))
  expect(pos.dist).toBeGreaterThanOrEqual(60)
})

test('a finger resting on the thread is never yanked by arriving tokens', async ({ page }) => {
  await completeOnboarding(page, PORT)

  const long = LONG
  await page.getByTestId('new-conversation').click()
  const input = page.getByTestId('composer-input')
  await input.fill(long)
  await input.press('Enter')

  const sc = page.locator('div.chat-scroll')
  await waitMidStream(sc)

  // Finger down (synthetic touchstart — the app's listener sees it exactly
  // like a real one). While it stays, NO snap may move the view, although
  // chunks keep landing.
  await sc.evaluate((el) => el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true })))
  const before = await sc.evaluate((el) => el.scrollTop)
  await page.waitForTimeout(400) // 2 chunks at 200ms; mid-stream leaves ≥ 3 more
  const mid = await sc.evaluate((el) => ({
    top: el.scrollTop,
    dist: el.scrollHeight - el.scrollTop - el.clientHeight,
  }))
  expect(mid.top).toBe(before) // the view never moved
  expect(mid.dist).toBeGreaterThan(10) // …while content landed below it

  // Finger up: the bottom moved away while the finger was down, so the next
  // snap must NOT yank the view back — the stick releases (pill appears) and
  // the position holds.
  await sc.evaluate((el) => el.dispatchEvent(new TouchEvent('touchend', { bubbles: true })))
  await expect(page.getByTestId('jump-to-bottom')).toBeVisible({ timeout: 5_000 })
  const end = await sc.evaluate((el) => ({
    top: el.scrollTop,
    dist: el.scrollHeight - el.scrollTop - el.clientHeight,
  }))
  expect(end.top).toBe(before) // still no yank
  expect(end.dist).toBeGreaterThanOrEqual(mid.dist) // …and the gap only grew
})

test('a downward finger drag breaks the stick even when scrollTop never changes', async ({ page }) => {
  await completeOnboarding(page, PORT)

  // Swallow scroll events: the finger drag below never moves scrollTop
  // either, so the touchmove delta is the ONLY signal the app has — the
  // gesture-level break must act on it alone.
  await page.evaluate(() => {
    document.addEventListener('scroll', (e) => e.stopPropagation(), true)
  })

  const input = page.getByTestId('composer-input')
  await page.getByTestId('new-conversation').click()
  await input.fill(LONG)
  await input.press('Enter')

  const sc = page.locator('div.chat-scroll')
  await waitMidStream(sc)

  // Finger down, then dragged DOWN the screen (clientY rising) — i.e. the
  // user scrolled the thread up — without ever committing it to scrollTop.
  await sc.evaluate((el) => {
    const mk = (y: number) => new Touch({ identifier: 1, target: el, clientX: 100, clientY: y })
    el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [mk(400)], changedTouches: [mk(400)] }))
    el.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [mk(440)], changedTouches: [mk(440)] }))
    el.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [mk(480)], changedTouches: [mk(480)] }))
    el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [mk(480)] }))
  })

  // The stick broke on the gesture alone: with scroll events swallowed and
  // scrollTop never moving, the touchmove delta was the only signal — if the
  // pill shows at all, the touch branch did it, not a distance rule.
  await expect(page.getByTestId('jump-to-bottom')).toBeVisible({ timeout: 5_000 })
  const top1 = await sc.evaluate((el) => el.scrollTop)
  await page.waitForTimeout(600)
  const top2 = await sc.evaluate((el) => el.scrollTop)
  expect(top2).toBe(top1)
})

test('with no input at all, the thread follows the whole stream (no false break)', async ({ page }) => {
  // Regression: right after sending a long message the thread shrinks for
  // one frame (measured -80px) and layout clamps scrollTop. The old
  // "scrollTop decreased" detectors read that as the user scrolling up:
  // following silently stopped and the pill appeared with zero input.
  await completeOnboarding(page, PORT)
  const input = page.getByTestId('composer-input')
  await page.getByTestId('new-conversation').click()
  await input.fill(LONG)
  await input.press('Enter')

  const sc = page.locator('div.chat-scroll')
  await waitMidStream(sc)
  const pill = page.getByTestId('jump-to-bottom')
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(200)
    expect(await pill.isVisible()).toBe(false)
    const dist = await sc.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
    expect(dist).toBeLessThan(5)
  }
})
