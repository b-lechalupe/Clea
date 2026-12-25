// Smoke tests — projects: CRUD, switcher, per-project
// conversations, model inheritance.
//
// Zero LLM surface: these flows are store + IndexedDB + UI, verified
// against the stub endpoint only for the conversation bits. Each test
// gets a fresh browser context (fresh IndexedDB) and starts from the
// onboarding gate.
//
// House rule: no native browser dialogs — create/rename/delete all go
// through the custom modal (data-testid "modal").

import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub, completeOnboarding, reloadSettled } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8766)

/** Create a project named `name` through the modal.
 *  v1 bars: with ≤4 projects the sidebar row is the "new project"
 *  shortcut (all-projects-btn). */
async function createProject(page: Page, name: string): Promise<void> {
  await page.getByTestId('all-projects-btn').click()
  await expect(page.getByTestId('modal')).toBeVisible()
  await page.getByTestId('modal-input').fill(name)
  await page.getByTestId('modal-confirm').click()
  await expect(page.locator('[data-testid="proj-block"] .it').filter({ hasText: name })).toHaveClass(/on/)
}

/** The settings gear of the project row named `name` (v1: sibling of the
 *  row button, not nested). */
function gearOf(page: Page, name: string) {
  return page.locator('[data-testid="proj-block"] .it').filter({ hasText: name }).getByTestId('project-gear')
}

let stub: ChildProcess

test.beforeAll(async () => {
  stub = await startStub(PORT, { MANY_MODELS: '1' }) // a second chat model for the panel's picker
})

test.afterAll(() => stub?.kill())

test('the topbar names the project the chat is in', async ({ page }) => {
  await completeOnboarding(page, PORT)
  // v1: the project name sits under the conversation title in the context
  // button (project-chip is now the icon only).
  await expect(page.getByTestId('project-name')).toHaveText('Clea')
  await createProject(page, 'Studio')
  await expect(page.getByTestId('project-name')).toHaveText('Studio')
  await page.getByTestId('project').filter({ hasText: 'Clea' }).click()
  await expect(page.getByTestId('project-name')).toHaveText('Clea')
})

test('create a project; its conversations stay in its lane', async ({ page }) => {
  await completeOnboarding(page, PORT)

  await createProject(page, 'Studio')

  // A conversation inside the new project gets its title…
  await page.getByTestId('composer-input').fill('In the studio')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('conv-title')).toHaveText('Stub Title', { timeout: 10_000 })

  // …is invisible from the root project…
  await page.getByTestId('project').filter({ hasText: 'Clea' }).click()
  await expect(page.getByTestId('conv-list')).not.toContainText('Stub Title')

  // …and comes back when the project is reopened.
  await page.getByTestId('project').filter({ hasText: 'Studio' }).click()
  await expect(page.getByTestId('conv-list')).toContainText('Stub Title')
})

test('the project system prompt reaches the model (S1 / M2-T2)', async ({ page }) => {
  await completeOnboarding(page, PORT)
  await createProject(page, 'Studio')

  // The gear opens the mockup's right slide-over directly — no dropdown.
  await gearOf(page, 'Studio').click()
  const panel = page.getByTestId('project-settings')
  await expect(panel).toBeVisible()
  // Flushed to the right edge once the slide-in animation has landed.
  await expect.poll(() =>
    panel.evaluate((el) => el.getBoundingClientRect().right === window.innerWidth),
  ).toBe(true)
  // Project-settings: "Project settings" above the project's name.
  await expect(panel.locator('.gs-head small')).toHaveText('Project settings')
  await expect(panel.getByRole('heading', { level: 2 })).toHaveText('Studio')
  await expect(page.getByTestId('settings-name')).toHaveValue('Studio')
  await expect(page.getByTestId('settings-model')).toBeVisible()
  expect(await page.getByTestId('modal-prompt').evaluate((el) => getComputedStyle(el).minHeight)).toBe('168px')
  await expect(panel.getByText('applies to this project only')).toBeVisible()
  await page.getByTestId('modal-prompt').fill('Always answer in French.')
  await page.getByTestId('settings-save').click()
  await expect(panel).toHaveCount(0)

  await page.getByTestId('composer-input').fill('hello')
  await page.getByTestId('composer-input').press('Enter')
  // The stub echoes the system message it actually received: proof the
  // prompt was sent, not just stored in the row.
  await expect(page.getByTestId('msg-assistant').last())
    .toContainText('system: "Always answer in French."', { timeout: 10_000 })

  // The root has no prompt of its own (empty string) → no system message.
  await page.getByTestId('project').filter({ hasText: 'Clea' }).click()
  await page.getByTestId('new-conversation').click()
  await page.getByTestId('composer-input').fill('hello again')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('msg-assistant').last()).not.toContainText('system:', { timeout: 10_000 })

  // The root prompt is editable too ("root included"), and it is
  // what root conversations then carry.
  await gearOf(page, 'Clea').click()
  await page.getByTestId('modal-prompt').fill('Be terse.')
  await page.getByTestId('settings-save').click()
  await page.getByTestId('new-conversation').click()
  await page.getByTestId('composer-input').fill('hello there')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('msg-assistant').last()).toContainText('system: "Be terse."', { timeout: 10_000 })
})

test('a new project inherits the root default model', async ({ page }) => {
  await completeOnboarding(page, PORT)

  // Point the root default at another chat model…
  await page.getByTestId('model-trigger').click()
  await page.getByTestId('model-option-stub-model-1').click()
  await expect(page.getByTestId('model-trigger')).toHaveText('stub-model-1')

  // …then create and open a project: its conversation starts on it.
  await createProject(page, 'Work')
  await expect(page.getByTestId('model-trigger')).toHaveText('stub-model-1')
})

test('changing the model in a project only retunes that project', async ({ page }) => {
  await completeOnboarding(page, PORT)

  await createProject(page, 'Side')
  await page.getByTestId('model-trigger').click()
  await page.getByTestId('model-option-stub-model-1').click()
  await expect(page.getByTestId('model-trigger')).toHaveText('stub-model-1')

  // Back to root: still on its own model.
  await page.getByTestId('project').filter({ hasText: 'Clea' }).click()
  await expect(page.getByTestId('model-trigger')).toHaveText('Stub Chat')
})

test('deleting a project removes its conversations (P4, Q9)', async ({ page }) => {
  await completeOnboarding(page, PORT)

  await createProject(page, 'Temp')
  await page.getByTestId('composer-input').fill('To be deleted')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('conv-title')).toHaveText('Stub Title', { timeout: 10_000 })

  // Delete through the settings panel (with confirmation in the modal)…
  await gearOf(page, 'Temp').click()
  await expect(page.getByTestId('settings-delete')).toBeVisible()
  await page.getByTestId('settings-delete').click()
  await expect(page.getByTestId('modal')).toBeVisible()
  await page.getByTestId('modal-confirm').click()

  // …the project and its conversations are gone, and the chat landed
  // back on root with a fresh conversation.
  await expect(page.getByTestId('project').filter({ hasText: 'Temp' })).toHaveCount(0)
  await expect(page.locator('[data-testid="proj-block"] .it').filter({ hasText: 'Clea' })).toHaveClass(/on/)
  await expect(page.locator('.hist .it')).toHaveCount(0)

  // And nothing survives a reload.
  await reloadSettled(page)
  await expect(page.getByTestId('project').filter({ hasText: 'Temp' })).toHaveCount(0)
  await expect(page.locator('.hist .it')).toHaveCount(0)
})

test('rename a project; the root panel has no delete (P2, P4)', async ({ page }) => {
  await completeOnboarding(page, PORT)

  // Only the root exists: its panel has no delete block.
  await expect(page.getByTestId('project-gear')).toHaveCount(1)
  await gearOf(page, 'Clea').click()
  await expect(page.getByTestId('project-settings')).toBeVisible()
  await expect(page.getByTestId('settings-delete')).toHaveCount(0)
  await page.getByTestId('settings-close').click()
  await expect(page.getByTestId('project-settings')).toHaveCount(0)

  await createProject(page, 'First')
  await expect(page.getByTestId('project-gear')).toHaveCount(2)

  // Rename inside the panel: prefilled with the current name.
  await gearOf(page, 'First').click()
  const name = page.getByTestId('settings-name')
  await expect(name).toHaveValue('First')
  await name.fill('Renamed')
  await page.getByTestId('settings-save').click()
  await expect(page.locator('[data-testid="proj-block"] .it').filter({ hasText: 'Renamed' })).toBeVisible()
})

// Through the panel: the project's default model is what its next
// conversation starts on.
test('the panel sets the project default model', async ({ page }) => {
  await completeOnboarding(page, PORT)

  // The house choice field, chat models only (the stub's second chat
  // model comes from MANY_MODELS).
  await page.getByTestId('project-gear').click()
  await page.getByTestId('settings-model').getByTestId('choice-trigger').click()
  await page.getByTestId('model-option-stub-model-1').click()
  await page.getByTestId('settings-save').click()

  await page.getByTestId('new-conversation').click()
  await expect(page.getByTestId('model-trigger')).toHaveText('stub-model-1')
})

test('cancel leaves everything untouched; Escape closes the dialog', async ({ page }) => {
  await completeOnboarding(page, PORT)

  // Cancel on create: no project appears.
  await page.getByTestId('all-projects-btn').click()
  await expect(page.getByTestId('modal')).toBeVisible()
  await page.getByTestId('modal-input').fill('Phantom')
  await page.getByTestId('modal-cancel').click()
  await expect(page.getByTestId('modal')).toHaveCount(0)
  await expect(page.getByTestId('project')).toHaveCount(1)

  // Escape on create: same.
  await page.getByTestId('all-projects-btn').click()
  await expect(page.getByTestId('modal')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('modal')).toHaveCount(0)
  await expect(page.getByTestId('project')).toHaveCount(1)

  // The settings slide-over: Cancel (and Escape) discards, nothing is stored.
  // clea has no name field — rename a real project.
  await createProject(page, 'Kept')
  await gearOf(page, 'Kept').click()
  await page.getByTestId('settings-name').fill('Renamed in vain')
  await page.getByTestId('modal-prompt').fill('should never be saved')
  await page.getByTestId('settings-cancel').click()
  await gearOf(page, 'Kept').click()
  await expect(page.getByTestId('settings-name')).toHaveValue('Kept')
  await expect(page.getByTestId('modal-prompt')).toHaveValue('')
  await page.getByTestId('modal-prompt').fill('also discarded')
  await page.keyboard.press('Escape')
  // Closing with changes asks first.
  await page.getByTestId('modal').getByRole('button', { name: 'Discard' }).click()
  await expect(page.getByTestId('project-settings')).toHaveCount(0)
})
