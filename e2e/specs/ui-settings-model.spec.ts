// The Model section's server card of
// settings.html ([data-sec="model"] [data-card="model"]), with Sync V2
// "Your other devices' addresses".
//   * The lead line, then the card: the flow line "Your messages → host"
//     (no segments: the managed provider is a later feature, so the
//     self-hosted mode is the only one, as it is for web search), the
//     server address (this device's own), the API key (optional, hidden
//     behind an eye button, shared with the paired devices).
//   * The address list shows the addresses the OTHER devices use (kv
//     "shared"), each with its device; the one in the field says "Chosen",
//     the others "Use" (fills the field, nothing is sent). No probing.
//     The list is there only when there are such addresses; it opens by
//     itself when this device cannot reach its own server (then a red card
//     says so above the card) or has no address yet.
//   * Save with a changed address: the key goes to that address only then;
//     Clea checks it serves the chat model. Served → saved, toast. Not
//     served, or no answer → a warning sheet names the case (model absent
//     vs server unreachable) with "Confirm anyway" (the typed settings
//     are saved) or "Cancel" (the previous address stays).
// completeOnboarding runs the app in English.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, completeOnboarding, reloadSettled } from '../helpers/stub'
import { workerPort } from '../helpers/ports'
import { openMockup, styleDiff, blurBoth, BOX, DEFAULT, TEXT } from '../helpers/style-compare'

const PORT = workerPort(8805)
const OTHER = workerPort(8806) // a second server, same model
const WRONG = workerPort(8807) // a server that does not serve the chat model
const DEAD = 'http://127.0.0.1:9' // nothing answers there
const DESKTOP = { width: 1280, height: 844 }

let stubs: ChildProcess[] = []
test.beforeAll(async () => {
  stubs = [await startStub(PORT), await startStub(OTHER), await startStub(WRONG, { MODELS_IDS: 'another-model' })]
})
test.afterAll(() => stubs.forEach((s) => s.kill()))

const here = `http://127.0.0.1:${PORT}`
const other = `http://127.0.0.1:${OTHER}`
const wrong = `http://127.0.0.1:${WRONG}`

/** kv rows, read and written in the page. */
const kv = (page: Page, key: string) => page.evaluate((key) => new Promise<Record<string, unknown> | undefined>((resolve) => {
  const open = indexedDB.open('clea')
  open.onsuccess = () => {
    const g = open.result.transaction('kv').objectStore('kv').get(key)
    g.onsuccess = () => { resolve(g.result?.value); open.result.close() }
  }
}), key)
const putKv = (page: Page, key: string, value: unknown) => page.evaluate(({ key, value }) => new Promise<void>((resolve) => {
  const open = indexedDB.open('clea')
  open.onsuccess = () => {
    const tx = open.result.transaction('kv', 'readwrite')
    tx.objectStore('kv').put({ key, value })
    tx.oncomplete = () => { open.result.close(); resolve() }
  }
}), { key, value })

/** What two other devices shared: two chat addresses. */
async function seedOthers(page: Page, chat = [other, DEAD]) {
  await putKv(page, 'shared', {
    fields: {},
    addresses: {
      chat: chat.map((addr, i) => ({ addr, by: i === 0 ? 'Office' : 'Phone', ts: 10 + i })),
      embeddings: [],
      websearch: [],
    },
  })
}

async function openModel(page: Page) {
  const menu = page.getByTestId('menu-btn')
  if (await menu.isVisible()) await menu.click()
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-model').click()
  await expect(page.getByTestId('settings-title')).toHaveText('Model')
}
async function start(page: Page, others?: string[]) {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  if (others) {
    await seedOthers(page, others)
    await reloadSettled(page)
  }
  await openModel(page)
}
const card = (page: Page) => page.getByTestId('model-card')
const list = (page: Page) => page.getByTestId('known-chat')

test('the card: lead, flow line, address, key behind an eye; no segments', async ({ page }) => {
  await start(page)
  await expect(page.getByTestId('settings-model').locator('.lead')).toHaveText("The model that answers in your conversations. Clea's only essential feature.")
  await expect(card(page).getByRole('radio')).toHaveCount(0)
  await expect(card(page).locator('.flow')).toHaveText(`Your messages → 127.0.0.1:${PORT}`)
  await expect(card(page).getByLabel('Server address')).toHaveValue(here)
  await expect(card(page).getByText('Specific to this device. OpenAI-compatible: llama-swap, Ollama, vLLM, LM Studio…')).toBeVisible()
  const key = page.getByTestId('api-key')
  await expect(key).toHaveAttribute('type', 'password')
  await expect(key).toHaveAttribute('placeholder', 'None')
  await expect(card(page).getByText('Shared with your paired devices. Never in the export.')).toBeVisible()
  const eye = card(page).getByRole('button', { name: 'Show the key' })
  await eye.click()
  await expect(key).toHaveAttribute('type', 'text')
  await expect(card(page).getByRole('button', { name: 'Hide the key' })).toHaveAttribute('aria-pressed', 'true')
  // The panel has no test button and no test result any more (no probing
  // of a typed address: Save checks it).
  await expect(page.getByTestId('test-connection')).toHaveCount(0)
  await expect(list(page)).toHaveCount(0) // no other device
})

test('an empty address: the flow line asks for it', async ({ page }) => {
  await start(page)
  await card(page).getByLabel('Server address').fill('')
  await expect(card(page).locator('.flow')).toHaveText('Address to fill in')
})

test('the other devices\' addresses: each with its device; Use fills the field and sends nothing', async ({ page }) => {
  await start(page, [other, DEAD])
  const l = list(page)
  await expect(l).toBeVisible()
  await expect(l.locator('summary b')).toHaveText("Your other devices' addresses")
  await expect(l.locator('summary small')).toHaveText('2 addresses · Office, Phone')
  await expect(l).not.toHaveAttribute('open', '') // this device reaches its server: closed
  await l.locator('summary').click()
  const rows = l.locator('.kn')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0).locator('b')).toHaveText(other)
  await expect(rows.nth(0).locator('small')).toHaveText('Used by Office')
  await expect(l.locator('.kn-note')).toHaveText('Pick the one this device can reach, or type another. Saving checks it with your key.')
  await rows.nth(0).getByRole('button', { name: `Use ${other}` }).click()
  await expect(card(page).getByLabel('Server address')).toHaveValue(other)
  await expect(page.getByTestId('toast').last()).toContainText('Address filled: save to check it with your key')
  await expect(rows.nth(0).locator('.end')).toHaveText('Chosen')
  await expect(page.getByTestId('settings-foot-text')).toHaveText('Unsaved changes')
  expect((await kv(page, 'app'))?.endpointUrl, 'nothing saved yet').toBe(here)
})

test('Save with a served address: checked with the key, then saved', async ({ page }) => {
  await start(page, [other])
  await expect(list(page)).toBeVisible()
  await list(page).locator('summary').click()
  await list(page).getByRole('button', { name: `Use ${other}` }).click()
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden({ timeout: 10_000 })
  await expect(page.getByTestId('toast').filter({ hasText: 'Server reached: it serves stub-chat-model' })).toBeVisible()
  expect((await kv(page, 'app'))?.endpointUrl).toBe(other)
})

test('Save with an address that does not answer: warning, Cancel keeps the previous address', async ({ page }) => {
  await start(page)
  await card(page).getByLabel('Server address').fill(DEAD)
  await page.getByTestId('save-settings').click()
  const sheet = page.getByTestId('modal')
  await expect(sheet).toContainText('Could not contact the server', { timeout: 15_000 })
  await expect(sheet).toContainText(`${DEAD} did not answer with your key.`)
  await expect(sheet).toContainText(`cancelling restores the previous address: ${here}.`)
  await sheet.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByTestId('settings')).toBeVisible()
  await expect(card(page).getByLabel('Server address')).toHaveValue(here)
  expect((await kv(page, 'app'))?.endpointUrl).toBe(here)
})

test('Save with an address that does not answer: Confirm anyway saves the typed settings', async ({ page }) => {
  await start(page)
  await card(page).getByLabel('Server address').fill(DEAD)
  await page.getByTestId('save-settings').click()
  const sheet = page.getByTestId('modal')
  await expect(sheet).toContainText('Could not contact the server', { timeout: 15_000 })
  await sheet.getByRole('button', { name: 'Confirm anyway' }).click()
  await expect(page.getByTestId('settings')).toBeHidden({ timeout: 10_000 })
  expect((await kv(page, 'app'))?.endpointUrl).toBe(DEAD)
})

test('Save with a server that does not serve the chat model: warning, Cancel keeps the previous address', async ({ page }) => {
  await start(page)
  await card(page).getByLabel('Server address').fill(wrong)
  await page.getByTestId('save-settings').click()
  const sheet = page.getByTestId('modal')
  await expect(sheet).toContainText('Your default model is not present', { timeout: 15_000 })
  await expect(sheet).toContainText(`${wrong} does not serve your default model, stub-chat-model.`)
  await sheet.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByTestId('settings')).toBeVisible()
  await expect(card(page).getByLabel('Server address')).toHaveValue(here)
  expect((await kv(page, 'app'))?.endpointUrl).toBe(here)
})

test('Save with a server that does not serve the chat model: Confirm anyway saves the typed settings', async ({ page }) => {
  await start(page)
  await card(page).getByLabel('Server address').fill(wrong)
  await page.getByTestId('save-settings').click()
  const sheet = page.getByTestId('modal')
  await expect(sheet).toContainText('Your default model is not present', { timeout: 15_000 })
  await sheet.getByRole('button', { name: 'Confirm anyway' }).click()
  await expect(page.getByTestId('settings')).toBeHidden({ timeout: 10_000 })
  const app = (await kv(page, 'app'))!
  expect(app.endpointUrl).toBe(wrong)
  expect(app.chatModel).toBe('stub-chat-model') // the model is kept, not swapped
})

test('this device cannot reach its server: a red card, the flow line, and the list opens by itself', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  const app = (await kv(page, 'app'))!
  await putKv(page, 'app', { ...app, endpointUrl: DEAD })
  await seedOthers(page, [other])
  await reloadSettled(page)
  await openModel(page)
  const down = page.getByTestId('model-down')
  await expect(down).toBeVisible({ timeout: 10_000 })
  await expect(down.locator('b')).toHaveText('The server does not answer')
  await expect(down.locator('p')).toHaveText('This device cannot reach 127.0.0.1:9. Your other devices use other addresses for this server: pick one below.')
  await expect(card(page).locator('.flow')).toHaveText('Unreachable from this device: 127.0.0.1:9')
  await expect(list(page)).toHaveAttribute('open', '')
  // Pick the other device's address and save: it works.
  await list(page).getByRole('button', { name: `Use ${other}` }).click()
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden({ timeout: 10_000 })
  expect((await kv(page, 'app'))?.endpointUrl).toBe(other)
})

async function mockModel(context: BrowserContext) {
  const m = await openMockup(context, 'settings.html', DESKTOP)
  await m.locator('#btnSet').click()
  await m.locator('.nav-item[data-go="model"]').click()
  await expect(m.locator('[data-card="model"]')).toBeVisible()
  return m
}

test('style vs settings.html: lead, card, flow, fields, eye, address list', async ({ page, context }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await seedOthers(page, [other, DEAD])
  await reloadSettled(page)
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-model').click()
  const m = await mockModel(context)
  await page.getByTestId('known-chat').locator('summary').click()
  await m.locator('#knChat summary').click()
  await blurBoth(page, m)
  await page.mouse.move(1, 1)
  await m.mouse.move(1, 1)
  const app = page.getByTestId('settings-model')
  const ms = m.locator('[data-sec="model"]')
  const diffs: string[] = []
  for (const [a, b, name, props] of [
    [app.locator('.lead'), ms.locator('.lead'), 'lead', [...TEXT, 'margin-top', 'margin-bottom']],
    [card(page), m.locator('[data-card="model"]'), 'card', [...BOX, 'width']],
    [card(page).locator('.flow'), m.locator('[data-flow="model"]'), 'flow line', DEFAULT],
    [card(page).getByLabel('Server address'), m.locator('#diyUrl'), 'address field', [...DEFAULT, 'height']],
    [page.getByTestId('api-key'), m.locator('#diyKey'), 'key field', [...DEFAULT, 'height']],
    [card(page).getByRole('button', { name: 'Show the key' }), m.locator('#btnEye'), 'eye', [...BOX, 'width', 'height']],
    [card(page).locator('.hint').first(), m.locator('[data-opt="model:diy"] .hint').first(), 'hint', TEXT],
    [list(page).locator('summary'), m.locator('#knChat summary'), 'list summary', BOX],
    [list(page).locator('.kn').first(), m.locator('#knChatL .kn').first(), 'address row', BOX],
    [list(page).locator('.kn').first().locator('b'), m.locator('#knChatL .kn b').first(), 'address', TEXT],
    [list(page).locator('.kn button').first(), m.locator('#knChatL .kn button').first(), 'Use', DEFAULT],
    [list(page).locator('.kn-note'), m.locator('#knChatL .kn-note'), 'note', [...TEXT, 'padding-left', 'padding-top']],
  ] as const) {
    for (const d of await styleDiff(a.first(), b.first(), [...props])) diffs.push(`${name} — ${d}`)
  }
  expect(diffs, 'computed styles that differ from the mockup').toEqual([])
})
