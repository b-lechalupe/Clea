// The "Models" group of the Model section in
// settings.html (`.grp-t` Models, #selModel, #btnLoad, #modelHint, the
// "Search in the wiki" disclosure: #embModel, #embWarn, #embUrl, #knEmbL).
//   * The Clea project model is the house choice field (chat models only),
//     with a refresh button; the hint says it is also in the Clea project
//     settings.
//   * "Search in the wiki" (a disclosure): its summary says how the wiki is
//     searched here ("Keywords" / "Semantic · <model>"); inside, the
//     embeddings model (a choice field with "None, keywords only") shared
//     by every device, and the embeddings address "if different".
//   * The wiki model chosen for the devices is absent from this server
//     the summary says "Keywords here · <model> not on this server", a
//     warning line explains it, the model is NOT
//     replaced, and the addresses where the other devices find it are
//     offered (Use fills the embeddings address).
//   * Save with a changed embeddings address checks it with the key (it
//     must serve the embeddings model), like the chat address: a warning
//     offers "Confirm anyway" or "Cancel" when it does not.
//   * No request leaves for a typed address before Save.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, completeOnboarding, reloadSettled } from '../helpers/stub'
import { workerPort } from '../helpers/ports'
import { openMockup, styleDiff, blurBoth, BOX, DEFAULT, TEXT } from '../helpers/style-compare'

const PORT = workerPort(8808)
const EMB = workerPort(8809) // another device's server that serves the wiki model
const DESKTOP = { width: 1280, height: 844 }
const LEX = 'lex-embed-model' // the devices' wiki model, absent from PORT

let stubs: ChildProcess[] = []
test.beforeAll(async () => {
  stubs = [await startStub(PORT), await startStub(EMB, { MODELS_IDS: `stub-chat-model,${LEX}` })]
})
test.afterAll(() => stubs.forEach((s) => s.kill()))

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

async function openModel(page: Page) {
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-model').click()
  await expect(page.getByTestId('settings-title')).toHaveText('Model')
}
async function start(page: Page) {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await openModel(page)
}
/** This device follows the devices' wiki model LEX, which its server lacks. */
async function startLex(page: Page) {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await putKv(page, 'app', { ...(await kv(page, 'app')), embeddingsModel: LEX })
  await putKv(page, 'shared', {
    fields: {},
    addresses: { chat: [], embeddings: [{ addr: `http://127.0.0.1:${EMB}`, by: 'Office', ts: 10 }], websearch: [] },
  })
  await reloadSettled(page)
  await openModel(page)
}
const wiki = (page: Page) => page.getByTestId('settings-wiki-search')
const trigger = (page: Page, id: string) => page.getByTestId(id).getByTestId('choice-trigger')

test('the Clea project model: a choice field of chat models, a refresh button, the hint', async ({ page }) => {
  await start(page)
  const sec = page.getByTestId('settings-model')
  await expect(sec.locator('.grp-t')).toHaveText('Models')
  await expect(sec.locator('select')).toHaveCount(0)
  await expect(sec.getByText('Clea project model')).toBeVisible()
  await expect(trigger(page, 'settings-chat-model')).toContainText('Stub Chat')
  await trigger(page, 'settings-chat-model').click()
  // One picker: the chat's list rows (ModelList).
  await expect(page.locator('.menu-panel .model-item')).toHaveCount(1) // no embedder, no image model
  await expect(page.getByTestId('model-option-stub-chat-model')).toContainText('Stub Chat')
  await page.keyboard.press('Escape')
  await expect(sec.getByText('Also in the Clea project settings. New projects inherit it.')).toBeVisible()
  await sec.getByRole('button', { name: 'Refresh the model list' }).click()
  await expect(page.getByTestId('toast').last()).toContainText('1 model found')
})

test('search in the wiki: keywords by default; pick a model, Save; the summary follows', async ({ page }) => {
  await start(page)
  const w = wiki(page)
  await expect(w.locator('summary b')).toHaveText('Search in the wiki')
  await expect(w.locator('summary small')).toHaveText('Keywords')
  await w.locator('summary').click()
  await expect(w.getByText('Embeddings model')).toBeVisible()
  await expect(trigger(page, 'settings-embeddings-model')).toContainText('None, keywords only')
  await expect(w.getByText('Shared by all your devices. Without a model, search uses keywords.')).toBeVisible()
  await expect(page.getByTestId('embeddings-url')).toHaveAttribute('placeholder', 'Same server as the chat')
  await trigger(page, 'settings-embeddings-model').click()
  await expect(page.locator('.menu-panel .model-item')).toHaveCount(2)
  await expect(page.getByTestId('model-option-none')).toContainText('None, keywords only')
  await expect(page.locator('.menu-panel .model-item').first()).toHaveAttribute('data-testid', 'model-option-none')
  await page.getByTestId('model-option-stub-embed-model').click()
  await expect(w.locator('summary small')).toHaveText('Semantic · stub-embed-model')
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden({ timeout: 10_000 })
  expect((await kv(page, 'app'))?.embeddingsModel).toBe('stub-embed-model')
})

test('the devices\' wiki model is absent here: keywords, a warning, the model kept, where the others find it', async ({ page }) => {
  await startLex(page)
  const w = wiki(page)
  await expect(w.locator('summary small')).toHaveText(`Keywords here · ${LEX} not on this server`, { timeout: 10_000 })
  await w.locator('summary').click()
  await expect(w.locator('.warnline')).toHaveText(`This server does not serve ${LEX}, the wiki model chosen for your devices. Here, search uses keywords; your notes are not recomputed with another model.`)
  await expect(trigger(page, 'settings-embeddings-model')).toContainText(LEX) // kept, never swapped
  const l = page.getByTestId('known-embeddings')
  await expect(l).toContainText(`Where your other devices find ${LEX}`)
  await expect(l.locator('.kn small')).toHaveText('Used by Office')
  await l.getByRole('button', { name: `Use http://127.0.0.1:${EMB}` }).click()
  await expect(page.getByTestId('embeddings-url')).toHaveValue(`http://127.0.0.1:${EMB}`)
  // Save checks that address with the key: it serves LEX → saved.
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden({ timeout: 10_000 })
  await expect(page.getByTestId('toast').filter({ hasText: `Server reached: it serves ${LEX}` })).toBeVisible()
  const app = await kv(page, 'app')
  expect(app?.embeddingsUrl).toBe(`http://127.0.0.1:${EMB}`)
  expect(app?.embeddingsModel).toBe(LEX)
})

test('Save with an embeddings address that does not serve the model: warning, Cancel keeps the previous one', async ({ page }) => {
  await startLex(page)
  await wiki(page).locator('summary').click()
  await page.getByTestId('embeddings-url').fill(`http://127.0.0.1:${PORT}`)
  await page.getByTestId('save-settings').click()
  const sheet = page.getByTestId('modal')
  await expect(sheet).toContainText('Your default model is not present', { timeout: 15_000 })
  await expect(sheet).toContainText(`does not serve your default model, ${LEX}`)
  await expect(sheet).toContainText('cancelling leaves the field empty.')
  await sheet.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByTestId('embeddings-url')).toHaveValue('')
  expect((await kv(page, 'app'))?.embeddingsUrl ?? '').toBe('')
})

test('Save with an embeddings address that does not serve the model: Confirm anyway saves it, model kept', async ({ page }) => {
  await startLex(page)
  await wiki(page).locator('summary').click()
  await page.getByTestId('embeddings-url').fill(`http://127.0.0.1:${PORT}`)
  await page.getByTestId('save-settings').click()
  const sheet = page.getByTestId('modal')
  await expect(sheet).toContainText('Your default model is not present', { timeout: 15_000 })
  await sheet.getByRole('button', { name: 'Confirm anyway' }).click()
  await expect(page.getByTestId('settings')).toBeHidden({ timeout: 10_000 })
  const app = (await kv(page, 'app'))!
  expect(app.embeddingsUrl).toBe(`http://127.0.0.1:${PORT}`)
  expect(app.embeddingsModel).toBe(LEX)
})

test('a typed address is not contacted before Save', async ({ page }) => {
  await start(page)
  const seen: string[] = []
  page.on('request', (r) => { if (r.url().includes(':9/') || r.url().includes(`:${EMB}/`)) seen.push(r.url()) })
  await page.getByTestId('endpoint-url').fill(`http://127.0.0.1:${EMB}`)
  await wiki(page).locator('summary').click()
  await page.getByTestId('embeddings-url').fill('http://127.0.0.1:9')
  await trigger(page, 'settings-embeddings-model').click()
  await page.getByTestId('model-option-stub-embed-model').click()
  await page.getByTestId('api-key').click()
  await page.getByTestId('settings-nav-general').click()
  await page.getByTestId('settings-nav-model').click()
  await page.waitForTimeout(1500) // any debounced probe would have left by now
  expect(seen, 'requests to typed addresses before Save').toEqual([])
})

async function mockModels(context: BrowserContext) {
  const m = await openMockup(context, 'settings.html', DESKTOP)
  await m.locator('#btnSet').click()
  await m.locator('.nav-item[data-go="model"]').click()
  await m.locator('details.more:has(#embStat) summary').click()
  return m
}

test('style vs settings.html: the Models group and the wiki search disclosure', async ({ page, context }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-model').click()
  await wiki(page).locator('summary').click()
  const m = await mockModels(context)
  await blurBoth(page, m)
  await page.mouse.move(1, 1)
  await m.mouse.move(1, 1)
  const sec = page.getByTestId('settings-model')
  const ms = m.locator('[data-sec="model"]')
  const diffs: string[] = []
  for (const [a, b, name, props] of [
    [sec.locator('.grp-t'), ms.locator('.grp-t'), 'group title', [...TEXT, 'margin-top', 'margin-bottom', 'padding-left']],
    [sec.getByText('Clea project model'), m.locator('label[for="selModel"]'), 'model label', TEXT],
    [trigger(page, 'settings-chat-model'), m.locator('#selModel'), 'model field', [...DEFAULT, 'height']],
    [sec.getByRole('button', { name: 'Refresh the model list' }), m.locator('#btnLoad'), 'refresh', [...BOX, 'width', 'height']],
    [sec.getByText('Also in the Clea project settings', { exact: false }), m.locator('#modelHint'), 'hint', TEXT],
    [wiki(page).locator('summary'), m.locator('details.more:has(#embStat) summary'), 'wiki summary', BOX],
    [wiki(page).locator('summary b'), m.locator('details.more:has(#embStat) summary b'), 'wiki title', TEXT],
    [wiki(page).locator('summary small'), m.locator('#embStat'), 'wiki status', TEXT],
    [trigger(page, 'settings-embeddings-model'), m.locator('#embModel'), 'embeddings field', [...DEFAULT, 'height']],
    [page.getByTestId('embeddings-url'), m.locator('#embUrl'), 'embeddings address', [...DEFAULT, 'height']],
  ] as const) {
    for (const d of await styleDiff(a.first(), b.first(), [...props])) diffs.push(`${name} — ${d}`)
  }
  expect(diffs, 'computed styles that differ from the mockup').toEqual([])
})
