// Export/import, the user flow.
//
// Profile A exports a backup (real download). A FRESH profile (fresh
// indexedDB) imports it through the settings UI (picker +
// confirmation): the conversation and the note come back, and
// re-importing the same archive is a no-op (merge, never clobber).
import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8773)

let stub: ChildProcess

test.beforeAll(async () => {
  stub = await startStub(PORT)
})

test.afterAll(() => stub?.kill())

/** A conversation with a real round-trip, plus one wiki note. */
async function seed(page: Page) {
  await completeOnboarding(page, PORT)
  await page.getByTestId('new-conversation').click()
  await page.getByTestId('composer-input').fill('Backup me, Clea.')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('msg-assistant')).toContainText('Backup me, Clea."')

  await page.getByTestId('open-wiki').click()
  await page.getByTestId('wiki-new').click()
  await page.getByTestId('wiki-title-input').fill('My note')
  await page.getByTestId('wiki-content-input').fill('# My note\n\ncontent')
  await page.getByTestId('wiki-save').click()
  await page.getByTestId('wiki-back').click()
}

test('export, import into a fresh profile: nothing lost; re-import is a no-op', async ({ page, browser }) => {
  await seed(page)

  // Export from profile A (a real file download).
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-data').click()
  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('backup-export').click(),
  ])
  const path = await dl.path()
  expect(path).toBeTruthy()
  // Sync V2: a version 2 archive, never any key material.
  const archive = JSON.parse(await readFile(path!, 'utf8'))
  expect(archive.version).toBe(2)
  expect(JSON.stringify(archive)).not.toMatch(/chatKey|webSearchKey|webSearchSelfKey|"apiKey"/)

  // Fresh profile (fresh IndexedDB): import the archive.
  const ctx = await browser.newContext()
  const p2 = await ctx.newPage()
  await completeOnboarding(p2, PORT)
  await p2.getByTestId('open-settings').click()
  await p2.getByTestId('settings-nav-data').click()
  await expect(p2.getByTestId('backup-section')).toBeVisible()

  await p2.setInputFiles('[data-testid="backup-file"]', path!)
  // The merge is confirmed in a ModalDialog, not a native confirm().
  await p2.getByTestId('modal').waitFor()
  await p2.getByTestId('modal-confirm').click()
  await expect(p2.getByTestId('toast').filter({ hasText: 'Backup imported.' })).toBeVisible() // A toast

  // The conversation and its answer came back.
  await p2.getByTestId('close-settings').click()
  await expect(p2.getByTestId('conv-list')).toContainText('Stub Title')
  await p2.getByTestId('conv-list').getByText('Stub Title').click()
  await expect(p2.getByTestId('msg-user')).toHaveCount(1)
  await expect(p2.getByTestId('msg-assistant')).toContainText('Backup me, Clea."')

  // …and the note did too.
  await p2.getByTestId('open-wiki').click()
  await expect(p2.getByTestId('wiki-list')).toContainText('My note')
  await p2.getByTestId('wiki-back').click()

  // Re-importing your own archive is a no-op: the merge is idempotent.
  await p2.getByTestId('open-settings').click()
  await p2.getByTestId('settings-nav-data').click()
  await p2.setInputFiles('[data-testid="backup-file"]', path!)
  await p2.getByTestId('modal').waitFor()
  await p2.getByTestId('modal-confirm').click()
  await expect(p2.getByTestId('toast').filter({ hasText: 'Backup imported.' })).toBeVisible() // A toast
  await p2.getByTestId('close-settings').click()
  // One conversation, with its original title: a fork would be titled
  // "Stub Title (other device)" and an import dupe would add a second row.
  await expect(p2.getByTestId('conv-list').getByText('Stub Title', { exact: true })).toHaveCount(1)

  await ctx.close()
})

test('importing a file that is not a Clea backup shows a calm error', async ({ page }) => {
  await completeOnboarding(page, PORT)
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-data').click()

  const dir = await mkdtemp(join(tmpdir(), 'clea-backup-'))
  const bad = join(dir, 'not-a-backup.json')
  await writeFile(bad, JSON.stringify({ hello: 'world' }))

  await page.setInputFiles('[data-testid="backup-file"]', bad)
  await page.getByTestId('modal').waitFor()
  await page.getByTestId('modal-confirm').click()
  // A readable one-liner, never a dead UI or a raw stack trace.
  await expect(page.getByTestId('toast').filter({ hasText: 'Not a valid Clea backup file.' })).toBeVisible() // A toast
})
