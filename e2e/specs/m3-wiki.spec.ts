// Smoke tests — the wiki UI:
// list + search, create, Markdown preview by default, edit/save/cancel,
// revisions restore, delete, project scoping with the namespace icons.
//
// Zero LLM surface: store + IndexedDB + UI, the stub endpoint exists only
// so onboarding can complete. Each test gets a fresh context (fresh DB).

import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8767)

let stub: ChildProcess

test.beforeAll(async () => {
  stub = await startStub(PORT)
})

test.afterAll(() => stub?.kill())

async function openWiki(page: Page) {
  await page.getByTestId('open-wiki').click()
  await expect(page.getByTestId('wiki')).toBeVisible()
}

async function createNote(page: Page, title: string, content: string) {
  await page.getByTestId('wiki-new').click()
  await page.getByTestId('wiki-title-input').fill(title)
  await page.getByTestId('wiki-content-input').fill(content)
  await page.getByTestId('wiki-save').click()
}

test('create, preview by default, edit, save, search (W2/W3)', async ({ page }) => {
  await completeOnboarding(page, PORT)
  await openWiki(page)
  // The subtitle is the project name only (mockup simplification).
  await expect(page.locator('.wiki-sub')).toHaveText('Clea')

  await createNote(page, 'Pricing', '# Pricing\n\nIdentity **3500** min.')

  // Back in view mode: rendered Markdown, not raw source.
  await expect(page.getByTestId('wiki-doc')).toContainText('Pricing')
  await expect(page.getByTestId('wiki-content-input')).not.toBeVisible()
  await expect(page.locator('.markdown strong')).toHaveText('3500')
  await expect(page.getByTestId('wiki-list')).toContainText('Pricing')

  // Edit mode swaps in the textarea with Save/Cancel. Escape on a CHANGED
  // draft asks; Discard drops it, nothing is lost silently.
  await page.getByTestId('wiki-edit').click()
  await expect(page.getByTestId('wiki-content-input')).toBeVisible()
  await page.getByTestId('wiki-content-input').fill('# Pricing\n\nCHANGED')
  await page.getByTestId('wiki-content-input').press('Escape')
  await expect(page.getByTestId('wiki-unsaved-modal')).toBeVisible()
  await page.getByTestId('modal-middle').click()
  await expect(page.getByTestId('wiki-doc')).not.toContainText('CHANGED') // discarded

  // A real save sticks…
  await page.getByTestId('wiki-edit').click()
  await page.getByTestId('wiki-content-input').fill('# Pricing\n\nUpdated body')
  await page.getByTestId('wiki-save').click()
  await expect(page.getByTestId('wiki-doc')).toContainText('Updated body')

  // …and search filters the list.
  await page.getByTestId('wiki-search').fill('pricing')
  await expect(page.getByTestId('wiki-entry')).toHaveCount(1)
  await page.getByTestId('wiki-search').fill('zzz-nothing')
  await expect(page.getByTestId('wiki-no-results')).toBeVisible()
  await page.getByTestId('wiki-search').fill('')
})

test('revisions: every update is recoverable, restore brings it back', async ({ page }) => {
  await completeOnboarding(page, PORT)
  await openWiki(page)
  await createNote(page, 'Journal', 'version one')
  await page.getByTestId('wiki-edit').click()
  await page.getByTestId('wiki-content-input').fill('version two')
  await page.getByTestId('wiki-save').click()

  await page.getByTestId('wiki-more').click() // The actions sit in "…"
  await page.getByTestId('wiki-revisions').click()
  await expect(page.getByTestId('wiki-revisions-modal')).toBeVisible()
  // One snapshot: "version one" (a new entry is written on Save, so
  // there is no empty first version any more).
  // A version is read in full first, then restored from its banner.
  const rows = page.getByTestId('wiki-revision')
  await expect(rows).toHaveCount(1)
  await rows.first().click()
  await page.getByTestId('wiki-restore').click()
  await expect(page.getByTestId('wiki-doc')).toContainText('version one')
})

test('delete goes through the modal and empties the list', async ({ page }) => {
  await completeOnboarding(page, PORT)
  await openWiki(page)
  await createNote(page, 'Bye', 'short-lived')
  await page.getByTestId('wiki-more').click() // The actions sit in "…"
  await page.getByTestId('wiki-delete').click()
  await expect(page.getByTestId('wiki-delete-modal')).toBeVisible()
  await page.getByTestId('modal-confirm').click()
  await expect(page.getByTestId('wiki-entry')).toHaveCount(0)
  await expect(page.getByTestId('wiki-doc')).toContainText('Choose an entry, or create one.')
})

test('A draft belongs to its entry — switching entries cannot overwrite another', async ({ page }) => {
  await completeOnboarding(page, PORT)
  await openWiki(page)
  await createNote(page, 'AAA', 'aaa original')
  await createNote(page, 'BBB', 'bbb original')

  // Edit AAA…
  await page.getByTestId('wiki-entry').filter({ hasText: 'AAA' }).click()
  await page.getByTestId('wiki-edit').click()
  await page.getByTestId('wiki-content-input').fill('AAA edited')
  // …click BBB: a changed draft must not be lost silently.
  await page.getByTestId('wiki-entry').filter({ hasText: 'BBB' }).click()
  await expect(page.getByTestId('wiki-unsaved-modal')).toBeVisible()

  // "Continue" (the mockup): stay in AAA's editor, the draft intact.
  await page.getByTestId('modal-cancel').click()
  await expect(page.getByTestId('wiki-content-input')).toHaveValue('AAA edited')
  await expect(page.getByTestId('wiki-title-input')).toHaveValue('AAA')

  // Clicking BBB again, then "Save": written to AAA only, then BBB opens.
  await page.getByTestId('wiki-entry').filter({ hasText: 'BBB' }).click()
  await page.getByTestId('modal-confirm').click()
  await expect(page.getByTestId('wiki-doc')).toContainText('bbb original')
  await page.getByTestId('wiki-entry').filter({ hasText: 'AAA' }).click()
  await expect(page.getByTestId('wiki-doc')).toContainText('AAA edited')

  // BBB was never written: still "bbb original", no duplicate titles.
  await page.getByTestId('wiki-entry').filter({ hasText: 'BBB' }).click()
  await expect(page.getByTestId('wiki-doc')).toContainText('bbb original')
  await expect(page.getByTestId('wiki-entry').filter({ hasText: 'AAA' })).toHaveCount(1)
  await expect(page.getByTestId('wiki-entry').filter({ hasText: 'BBB' })).toHaveCount(1)
})

// --- projects ----------------------------------------------------------------
test('projects: notes are scoped, root notes wear the star icon', async ({ page }) => {
  await completeOnboarding(page, PORT)
  // A root note…
  await openWiki(page)
  await createNote(page, 'Home note', 'root content')
  // …then switch to a new project.
  await page.getByTestId('wiki-back').click()
  await page.getByTestId('all-projects-btn').click()
  await page.getByTestId('modal-input').fill('Studio')
  await page.getByTestId('modal-confirm').click()
  await openWiki(page)

  // The project note…
  await createNote(page, 'Studio note', 'studio content')
  await expect(page.getByTestId('wiki-entry')).toHaveCount(2) // both in scope

  // …and the root one is distinguishable by icon (folder vs star):
  // exactly one entry carries the home icon, titled with the root name.
  const homeIcons = page.locator('.wi-ico[title="Clea"]')
  await expect(homeIcons).toHaveCount(1)
  await expect(homeIcons.locator('..').locator('..')).toContainText('Home note')

  // Back at root: no icons at all (everything IS root).
  await page.getByTestId('wiki-back').click()
  await page.getByTestId('project').filter({ hasText: 'Clea' }).click()
  await openWiki(page)
  await expect(page.getByTestId('wiki-entry')).toHaveCount(1)
  await expect(page.getByTestId('wiki-ns-icon')).toHaveCount(0)
})
