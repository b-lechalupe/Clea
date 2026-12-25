// One model list (on a phone with 9 models): the chat
// showed the search, the settings did not. The chat kept the embeddings
// model in its list, the settings dropped it — two rules for one list.
// Now one rule (llm.ts isChatModel: text out, not an embedder) and one
// ModelList: the chat picker, the general settings and the project
// settings show the same rows, and the search above 8 in all three.
import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const EIGHT = workerPort(8814) // stub-chat-model + 7 = 8 chat models (+ embed, + image)
const NINE = workerPort(8815) // stub-chat-model + 8 = 9 chat models
const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1280, height: 844 }

let stubs: ChildProcess[] = []
test.beforeAll(async () => {
  stubs = [await startStub(EIGHT, { MANY_MODELS: '7' }), await startStub(NINE, { MANY_MODELS: '8' })]
})
test.afterAll(() => stubs.forEach((s) => s.kill()))

const rows = (page: Page) => page.locator('.menu-panel .model-item')

/** Rows and search of the three pickers, in order: chat, settings, project. */
async function pickers(page: Page, viewport: { width: number; height: number }, port: number) {
  await page.setViewportSize(viewport)
  await completeOnboarding(page, port)
  const seen: { rows: number; search: number; embed: number }[] = []
  const look = async () => {
    await expect(rows(page).first()).toBeVisible()
    seen.push({
      rows: await rows(page).count(),
      search: await page.getByTestId('model-filter').count(),
      embed: await page.getByTestId('model-option-stub-embed-model').count(),
    })
    await page.keyboard.press('Escape')
    await expect(page.locator('.menu-panel')).toHaveCount(0)
  }
  await page.getByTestId('model-trigger').click()
  await look()
  if (viewport.width <= 720) await page.getByTestId('menu-btn').click()
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-model').click()
  await page.getByTestId('settings-chat-model').getByTestId('choice-trigger').click()
  await look()
  if (viewport.width <= 720) await page.getByTestId('settings-back').click() // the phone's close is on the list
  await page.getByTestId('close-settings').click()
  if (viewport.width <= 720) await page.getByTestId('menu-btn').click()
  await page.getByTestId('project-gear').first().click()
  await page.getByTestId('settings-model').getByTestId('choice-trigger').click()
  await look()
  return seen
}

test('phone, 9 chat models: the search in the chat AND in both settings, same rows', async ({ page }) => {
  const s = await pickers(page, PHONE, NINE)
  expect(s).toEqual([0, 1, 2].map(() => ({ rows: 9, search: 1, embed: 0 })))
})

test('desktop, 8 chat models (+ an embedder): no search anywhere, the embedder nowhere', async ({ page }) => {
  const s = await pickers(page, DESKTOP, EIGHT)
  expect(s).toEqual([0, 1, 2].map(() => ({ rows: 8, search: 0, embed: 0 })))
})
