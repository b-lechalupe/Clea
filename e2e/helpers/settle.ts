// Wait for the screen to be still, instead of a fixed delay.
//
// "Still" = no finite CSS animation or transition running (menus, sheets,
// hover colors), and no phone-Back history move in flight (the deferred
// history.back() of src/lib/backStack.ts, exposed on the dev server as
// window.__cleaBackIdle). Endless animations (spinners, the streaming
// dot) are ignored: they never finish. Then two frames, so layout and
// paint have caught up before the test measures.
import type { Page } from '@playwright/test'

export async function settle(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const idle = (window as unknown as { __cleaBackIdle?: () => boolean }).__cleaBackIdle?.() ?? true
    const moving = document.getAnimations().filter((a) => {
      if (a.playState !== 'running' && a.playState !== 'pending') return false
      return a.effect?.getTiming().iterations !== Infinity
    })
    return idle && moving.length === 0
  })
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
}
