// Project settings — project-settings.html.
//   * One page in the settings drawer style (.gs.one: 580 px on a desktop,
//     the whole screen on a phone): the head shows the namespace icon,
//     "Project settings" and the project's name (live while typing); then
//     name, default model (the house choice field), the system prompt
//     (grows with its text, no inner scroll), and the deletion. Clea (root)
//     has no name field and no deletion; its model is the general one.
//   * An empty name blocks Save with a message (it was silently ignored).
//   * The footer works like the general settings: "Back to chat" until
//     something changes, then Cancel / Save; closing with changes asks.
//   * Deleting states what goes with the project, and that it also applies
//     to the synced devices.
//   * Connectors (MCP) are a later feature: no connectors block.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'
import { openMockup, styleDiff, blurBoth, BOX, DEFAULT, SIZE, TEXT } from '../helpers/style-compare'

const PORT = workerPort(8812)
const DESKTOP = { width: 1280, height: 844 }
const MOBILE = { width: 390, height: 844 }

let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT, { MANY_MODELS: '1' }) })
test.afterAll(() => stub?.kill())

const gearOf = (page: Page, name: string) =>
  page.locator('[data-testid="proj-block"] .it').filter({ hasText: name }).getByTestId('project-gear')
async function createProject(page: Page, name: string) {
  await page.getByTestId('all-projects-btn').click()
  await page.getByTestId('modal-input').fill(name)
  await page.getByTestId('modal-confirm').click()
  await expect(page.locator('[data-testid="proj-block"] .it').filter({ hasText: name })).toBeVisible()
}
const panel = (page: Page) => page.getByTestId('project-settings')
const foot = (page: Page) => page.getByTestId('project-settings-foot')

test('a project: head, name, model, prompt, deletion; no connectors', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await createProject(page, 'Studio')
  await gearOf(page, 'Studio').click()
  await expect(panel(page)).toBeVisible()
  expect(Math.round((await panel(page).boundingBox())!.width)).toBe(580)
  await expect(panel(page).locator('.gs-head small')).toHaveText('Project settings')
  await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('Studio')
  await expect(panel(page).locator('.gs-head .wi-ico')).not.toHaveClass(/home/)
  await expect(panel(page).getByLabel('Name')).toHaveValue('Studio')
  await expect(panel(page).getByText('Default model')).toBeVisible()
  await expect(page.getByTestId('settings-model').getByTestId('choice-trigger')).toContainText('Stub Chat')
  await expect(panel(page).getByText('For new conversations. Choosing a model in a conversation changes it here too.')).toBeVisible()
  await expect(panel(page).locator('.grp-t').first()).toHaveText('System prompt')
  await expect(panel(page).getByText('Applies to this project only. You can also ask the assistant to change it.')).toBeVisible()
  await expect(panel(page).locator('.grp-t').last()).toHaveText('Deletion')
  await expect(page.getByTestId('settings-delete').locator('b')).toHaveText('Delete this project')
  await expect(panel(page).locator('select')).toHaveCount(0)
  await expect(panel(page).getByText(/connector/i)).toHaveCount(0)
  // The head follows the name while typing.
  await panel(page).getByLabel('Name').fill('Studio Meridian')
  await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('Studio Meridian')
})

test('Clea: no name field, no deletion; its model is the general one', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await gearOf(page, 'Clea').click()
  await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('Clea')
  await expect(panel(page).locator('.gs-head .wi-ico')).toHaveClass(/home/)
  await expect(page.getByTestId('settings-name')).toHaveCount(0)
  await expect(page.getByTestId('settings-delete')).toHaveCount(0)
  await expect(panel(page).getByText('Clea project model')).toBeVisible()
  await expect(panel(page).getByText('Also in the general settings. New projects inherit it.')).toBeVisible()
  await expect(panel(page).getByText('Applies to the Clea project only, not to other projects. You can also ask the assistant to change it.')).toBeVisible()
  // The same value as the general settings, both ways.
  await page.getByTestId('settings-model').getByTestId('choice-trigger').click()
  await page.getByTestId('model-option-stub-model-1').click()
  await page.getByTestId('settings-save').click()
  await expect(panel(page)).toHaveCount(0)
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-model').click()
  await expect(page.getByTestId('settings-chat-model').getByTestId('choice-trigger')).toContainText('stub-model-1')
})

test('footer: Back to chat, then Cancel / Save; Save toasts; an empty name blocks Save', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await createProject(page, 'Studio')
  await gearOf(page, 'Studio').click()
  await expect(foot(page).getByTestId('settings-leave')).toHaveText('Back to chat')
  await expect(foot(page).getByTestId('settings-save')).toBeHidden()
  await expect(foot(page).getByTestId('settings-foot-text')).toHaveText('All saved')
  const name = panel(page).getByLabel('Name')
  await name.fill('   ')
  await expect(foot(page).getByTestId('settings-foot-text')).toHaveText('Unsaved changes')
  await foot(page).getByTestId('settings-save').click()
  await expect(panel(page).locator('.err')).toHaveText('Give the project a name.')
  await expect(name).toHaveAttribute('aria-invalid', 'true')
  await expect(name).toBeFocused()
  await expect(panel(page)).toBeVisible()
  await name.fill('Atelier')
  await expect(panel(page).locator('.err')).toBeHidden()
  await foot(page).getByTestId('settings-save').click()
  await expect(panel(page)).toHaveCount(0)
  await expect(page.getByTestId('toast').last()).toContainText('Project settings saved')
  await expect(page.locator('[data-testid="proj-block"] .it').filter({ hasText: 'Atelier' })).toBeVisible()
})

test('closing with changes asks first; the prompt grows with its text', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await gearOf(page, 'Clea').click()
  const prompt = page.getByTestId('modal-prompt')
  const h0 = (await prompt.boundingBox())!.height
  await prompt.fill(Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n'))
  await expect.poll(async () => (await prompt.boundingBox())!.height).toBeGreaterThan(h0 + 100)
  expect(await prompt.evaluate((el) => el.scrollHeight <= el.clientHeight + 1), 'no inner scroll').toBe(true)
  await page.getByTestId('settings-close').click()
  const ask = page.getByTestId('modal')
  await expect(ask).toContainText('Save your changes?')
  await expect(ask).toContainText("This project's settings have changed.")
  await ask.getByRole('button', { name: 'Keep editing' }).click()
  await expect(prompt).toHaveValue(/Line 20$/)
  await page.keyboard.press('Escape')
  await ask.getByRole('button', { name: 'Discard' }).click()
  await expect(panel(page)).toHaveCount(0)
  await gearOf(page, 'Clea').click()
  await expect(prompt).toHaveValue('')
})

test('deleting states what goes with the project', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await createProject(page, 'Temp')
  await gearOf(page, 'Temp').click()
  await page.getByTestId('settings-delete').click()
  await expect(page.getByTestId('modal')).toContainText('Delete “Temp”?')
  await expect(page.getByTestId('modal')).toContainText('This project is empty. The deletion also applies to your synced devices. It cannot be undone.')
  await page.getByTestId('modal-cancel').click()
  await page.getByTestId('settings-leave').click()
  await page.getByTestId('composer-input').fill('To be deleted')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('conv-title')).toHaveText('Stub Title', { timeout: 10_000 })
  await gearOf(page, 'Temp').click()
  await page.getByTestId('settings-delete').click()
  await expect(page.getByTestId('modal')).toContainText('This project contains 1 conversation, which will be deleted with it.')
  await expect(page.getByTestId('modal-confirm')).toHaveText('Delete the project')
  await page.getByTestId('modal-confirm').click()
  await expect(page.getByTestId('project').filter({ hasText: 'Temp' })).toHaveCount(0)
})

test('phone: the whole screen; Back closes', async ({ page }) => {
  await page.setViewportSize(MOBILE)
  await completeOnboarding(page, PORT)
  await page.getByTestId('menu-btn').click()
  await gearOf(page, 'Clea').click()
  expect(Math.round((await panel(page).boundingBox())!.width)).toBe(390)
  await page.goBack()
  await expect(panel(page)).toHaveCount(0)
})

async function mockProject(context: BrowserContext, size = DESKTOP) {
  const m = await openMockup(context, 'project-settings.html', size)
  if (size === MOBILE) await m.locator('#btnSide').click()
  await m.locator('[data-set="meridian"]').click()
  await expect(m.locator('#gs')).toBeVisible()
  return m
}

test('style vs project-settings.html (desktop)', async ({ page, context }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await createProject(page, 'Studio Meridian')
  await gearOf(page, 'Studio Meridian').click()
  const m = await mockProject(context)
  await blurBoth(page, m)
  await page.mouse.move(1, 1)
  await m.mouse.move(1, 1)
  const diffs: string[] = []
  for (const [a, b, name, props] of [
    [panel(page), m.locator('#gs'), 'panel', [...BOX, ...SIZE, 'background-color', 'box-shadow']],
    [panel(page).locator('.gs-head'), m.locator('.gs-head'), 'head', [...BOX, 'height']],
    [panel(page).locator('.gs-head .wi-ico'), m.locator('#headIco .wi-ico'), 'icon', [...BOX, 'width', 'height', 'color']],
    [panel(page).locator('.gs-head small'), m.locator('.gs-head .ttl small'), 'kicker', TEXT],
    [panel(page).getByRole('heading', { level: 2 }), m.locator('#gsTitle'), 'title', TEXT],
    [panel(page).locator('.group').first(), m.locator('.group').first(), 'group', [...BOX, 'width']],
    [page.getByTestId('settings-name'), m.locator('#pName'), 'name field', [...DEFAULT, 'height']],
    [page.getByTestId('settings-model').getByTestId('choice-trigger'), m.locator('#pModel'), 'model field', [...DEFAULT, 'height']],
    [panel(page).locator('.grp-t').first(), m.locator('.grp-t').first(), 'group title', [...TEXT, 'margin-top', 'margin-bottom', 'padding-left']],
    [page.getByTestId('modal-prompt'), m.locator('#pPrompt'), 'prompt', [...DEFAULT, 'min-height']],
    [panel(page).locator('.note').first(), m.locator('#promptHint'), 'prompt note', [...TEXT, 'margin-top']],
    [page.getByTestId('settings-delete'), m.locator('#btnDel'), 'delete row', [...DEFAULT, 'min-height']],
    [page.getByTestId('settings-delete').locator('b'), m.locator('#btnDel b'), 'delete label', TEXT],
    [foot(page), m.locator('.gs-foot'), 'footer', [...BOX, 'background-color']],
    [foot(page).getByTestId('settings-leave'), m.locator('#btnLeave'), 'Back to chat', DEFAULT],
  ] as const) {
    for (const d of await styleDiff(a.first(), b.first(), [...props])) diffs.push(`${name} — ${d}`)
  }
  expect(diffs, 'computed styles that differ from the mockup').toEqual([])
})
