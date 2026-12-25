// The Data and Privacy sections of
// settings.html ([data-sec="data"], [data-sec="privacy"]).
//   * Data: a lead with what is stored here (entries, approximate size),
//     two action rows — Export all / Import a file, each with what it does —
//     and a note pointing to the wiki for one entry. Export and import act
//     at once and answer with a toast. The import keeps its
//     confirmation (it applies the archive's deletions; the mockup has
//     none).
//   * Privacy: everything that leaves the app, one row per destination with
//     its dot and its flow text — the model always, web search when on,
//     sync when paired; a row opens its section. Connectors are a later
//     feature (no MCP yet): no "Active connectors" block.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'
import { openMockup, styleDiff, blurBoth, BOX, DEFAULT, TEXT } from '../helpers/style-compare'

const PORT = workerPort(8811)
const DESKTOP = { width: 1280, height: 844 }

let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

async function open(page: Page, section: string) {
  await page.getByTestId('open-settings').click()
  await page.getByTestId(`settings-nav-${section}`).click()
}
async function start(page: Page, section: string) {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await open(page, section)
}

test('Data: what is stored here, Export all, Import a file, the wiki note', async ({ page }) => {
  await start(page, 'data')
  const sec = page.getByTestId('backup-section')
  await expect(sec.locator('.lead')).toHaveText(/^\d+ entr(y|ies), about [\d.]+ ([kMG]B|B), stored on this device\.$/)
  await expect(page.getByTestId('backup-export').locator('b')).toHaveText('Export all')
  await expect(page.getByTestId('backup-export').locator('small')).toHaveText('Projects, conversations, wiki and settings in one JSON file, without your API keys.')
  await expect(page.getByTestId('backup-import').locator('b')).toHaveText('Import a file')
  await expect(page.getByTestId('backup-import').locator('small')).toHaveText('Merges with what is here: the newest entry is kept.')
  await expect(sec.locator('.note')).toHaveText('To export a single entry, go through the wiki.')
  await expect(page.getByTestId('settings-nav-data').locator('em')).toHaveText(/^\d+ entr(y|ies)$/)
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('backup-export').click()])
  expect(download.suggestedFilename()).toMatch(/\.json$/)
  await expect(page.getByTestId('toast').last()).toContainText('Export created')
  await expect(page.getByTestId('settings-leave')).toBeVisible() // acts at once, nothing to save
})

test('Data: the entry count follows the conversations', async ({ page }) => {
  await start(page, 'data')
  const lead = page.getByTestId('backup-section').locator('.lead')
  const before = Number((await lead.textContent())!.split(' ')[0])
  await page.getByTestId('settings-leave').click()
  await page.getByTestId('composer-input').fill('hello')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('msg-assistant')).toBeVisible({ timeout: 15_000 })
  await open(page, 'data')
  await expect(lead).toHaveText(new RegExp(`^${before + 1} entr`))
})

test('Privacy: the model always; web search once on; a row opens its section', async ({ page }) => {
  await start(page, 'privacy')
  const sec = page.getByTestId('settings-privacy')
  await expect(sec.locator('.lead')).toHaveText('Everything that leaves the app, and where to. The rest stays on this device.')
  const rows = page.getByTestId('privacy-row')
  await expect(rows).toHaveCount(1)
  await expect(rows.first().locator('b')).toHaveText('Model')
  await expect(rows.first().locator('small')).toHaveText(`Your messages → 127.0.0.1:${PORT}`)
  await expect(rows.first().locator('.dot')).toHaveClass(/own/)
  await expect(sec.locator('.note')).toHaveText('A confidential conversation is neither saved nor synced, unless you ask to save it.')
  await expect(page.getByTestId('settings-nav-privacy').locator('em')).toHaveText('1 destination')
  await expect(sec.getByText('Active connectors')).toHaveCount(0)
  // Turn web search on (self-hosted) and save.
  await page.getByTestId('settings-nav-web').click()
  const card = page.getByTestId('web-search-card')
  await card.getByRole('radio', { name: 'Self-hosted' }).click()
  await card.locator('.disc').getByRole('button', { name: 'Turn on' }).click()
  await card.getByLabel('Engine address').fill('http://searx.lan:8080')
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden()
  await open(page, 'privacy')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(1).locator('b')).toHaveText('Web search')
  await expect(rows.nth(1).locator('small')).toHaveText('Your queries → searx.lan:8080')
  await expect(page.getByTestId('settings-nav-privacy').locator('em')).toHaveText('2 destinations')
  await rows.first().click()
  await expect(page.getByTestId('settings-title')).toHaveText('Model')
})

async function mockSection(context: BrowserContext, k: string) {
  const m = await openMockup(context, 'settings.html', DESKTOP)
  await m.locator('#btnSet').click()
  await m.locator(`.nav-item[data-go="${k}"]`).click()
  await expect(m.locator(`[data-sec="${k}"]`)).toBeVisible()
  return m
}

test('style vs settings.html: Data and Privacy', async ({ page, context }) => {
  await start(page, 'data')
  const m = await mockSection(context, 'data')
  await blurBoth(page, m)
  await page.mouse.move(1, 1)
  await m.mouse.move(1, 1)
  const diffs: string[] = []
  const cmp = async (a: ReturnType<Page['locator']>, b: ReturnType<Page['locator']>, name: string, props: string[]) => {
    for (const d of await styleDiff(a.first(), b.first(), props)) diffs.push(`${name} — ${d}`)
  }
  const data = page.getByTestId('backup-section')
  await cmp(data.locator('.lead'), m.locator('[data-sec="data"] .lead'), 'data lead', [...TEXT, 'margin-bottom'])
  await cmp(data.locator('.group').first(), m.locator('[data-sec="data"] .group'), 'data group', BOX)
  await cmp(page.getByTestId('backup-export'), m.locator('#btnExport'), 'export row', [...DEFAULT, 'min-height'])
  await cmp(page.getByTestId('backup-export').locator('svg'), m.locator('#btnExport svg'), 'export icon', ['width', 'height', 'color'])
  await cmp(page.getByTestId('backup-export').locator('b'), m.locator('#btnExport b'), 'export title', TEXT)
  await cmp(page.getByTestId('backup-export').locator('small'), m.locator('#btnExport small'), 'export text', TEXT)
  await cmp(data.locator('.note'), m.locator('[data-sec="data"] .note'), 'data note', [...TEXT, 'margin-top', 'padding-left'])
  await page.getByTestId('settings-nav-privacy').click()
  await m.locator('.nav-item[data-go="privacy"]').click()
  await page.mouse.move(1, 1)
  await m.mouse.move(1, 1)
  const priv = page.getByTestId('settings-privacy')
  await cmp(priv.locator('.lead'), m.locator('#privLead'), 'privacy lead', [...TEXT, 'margin-bottom'])
  await cmp(page.getByTestId('privacy-row'), m.locator('#privList .row'), 'privacy row', [...DEFAULT, 'min-height'])
  await cmp(page.getByTestId('privacy-row').locator('.dot'), m.locator('#privList .row .dot'), 'dot', [...BOX, 'width', 'height'])
  await cmp(page.getByTestId('privacy-row').locator('b'), m.locator('#privList .row b'), 'destination', TEXT)
  await cmp(page.getByTestId('privacy-row').locator('small'), m.locator('#privList .row small'), 'flow text', TEXT)
  await cmp(priv.locator('.note'), m.locator('[data-sec="privacy"] .note'), 'privacy note', [...TEXT, 'margin-top', 'padding-left'])
  expect(diffs, 'computed styles that differ from the mockup').toEqual([])
})
