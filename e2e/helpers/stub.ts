// Shared e2e helpers: stub endpoint lifecycle + onboarding walkthrough.

import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, type Locator, type Page } from '@playwright/test'

const STUB_SCRIPT = fileURLToPath(new URL('../../tests/stub-server.mjs', import.meta.url))

/** Spawn the stub endpoint on `port`; resolves once it answers /v1/models. */
export async function startStub(port: number, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  // Fail loudly if a stray stub is already listening: the health check
  // below would otherwise pass against the OLD process (stale models,
  // stale behavior) and the tests would pass for the wrong reasons.
  // The previous test's stub may still be stopping (afterAll does not wait
  // for it): give it 2 s before calling it stray.
  const answers = () => fetch(`http://127.0.0.1:${port}/v1/models`).then((r) => r.ok, () => false)
  for (const end = Date.now() + 2000; await answers(); ) {
    if (Date.now() > end)
      throw new Error(`port ${port} is already serving /v1/models — kill the stray stub (pkill -f stub-server) and retry`)
    await new Promise((r) => setTimeout(r, 50))
  }

  const stub = spawn(process.execPath, [STUB_SCRIPT], {
    env: { ...process.env, PORT: String(port), ...extraEnv },
    stdio: 'ignore',
  })
  await new Promise<void>((resolve, reject) => {
    const tries = setInterval(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/v1/models`)
        if (res.ok) {
          clearInterval(tries)
          resolve()
        }
      } catch {
        /* not up yet */
      }
    }, 100)
    setTimeout(() => {
      clearInterval(tries)
      reject(new Error('stub did not start'))
    }, 5000)
  })
  return stub
}

/**
 * Walk the first-run settings gate and save, pointing at the stub on
 * `port` with the given chat model selected.
 */
export async function completeOnboarding(page: Page, port: number, model = 'stub-chat-model'): Promise<void> {
  await page.goto('/')
  const gate = page.getByTestId('settings-gate')
  await expect(gate).toBeVisible()
  await page.getByTestId('endpoint-url').fill(`http://127.0.0.1:${port}`)
  await page.getByTestId('test-connection').click()
  await expect(page.getByTestId('test-result')).toBeVisible()
  await page.getByTestId('chat-model-select').selectOption(model)
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('conv-list')).toBeVisible()
}

/**
 * Reload once the phone-Back history has settled. A layer closed by its
 * own button (dialog, menu) drops its history entry with a DEFERRED
 * `history.back()` (src/lib/backStack.ts); a reload issued before that
 * pop lands is aborted (net::ERR_ABORTED). Wait until the current entry
 * is no layer's, then reload.
 */
export async function reloadSettled(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => Boolean((history.state as { backStack?: boolean } | null)?.backStack)))
    .toBe(false)
  await page.reload()
}
