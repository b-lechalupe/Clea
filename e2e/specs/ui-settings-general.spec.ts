// The General section of settings.html
// ([data-sec="general"]): Language (a choice field, never a toggle or a
// <select>), Appearance (Light / Dark segments), and under "Conversations"
// the "Delete without confirmation" switch.
//   * All three wait for Save like the rest of the panel (the mockup's
//     capture() holds them): they make the footer show Cancel / Save, Cancel
//     puts them back. The theme previews at once (the mockup re-renders
//     html[data-theme]) and Cancel restores it; the language applies on Save.
//   * The status line of General is "<language> · <theme>".
//   * The topbar theme button still switches at once (outside the panel)
//     and the panel shows the current theme.
// The first-run gate keeps its own language toggle (onboarding is a later,
// separate design): m0-smoke is unchanged.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'
import { openMockup, styleDiff, blurBoth, BOX, DEFAULT, SIZE, TEXT } from '../helpers/style-compare'

const PORT = workerPort(8804)
const DESKTOP = { width: 1280, height: 844 }

let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

async function openGeneral(page: Page) {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await page.getByTestId('open-settings').click()
  await expect(page.getByTestId('settings-title')).toHaveText('General')
}
const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme)
const stored = (page: Page) => page.evaluate(() => new Promise<Record<string, unknown>>((resolve) => {
  const open = indexedDB.open('clea')
  open.onsuccess = () => {
    const g = open.result.transaction('kv').objectStore('kv').get('app')
    g.onsuccess = () => { resolve((g.result?.value ?? {}) as Record<string, unknown>); open.result.close() }
  }
}))
async function pickLanguage(page: Page, label: string) {
  await page.getByTestId('settings-language').getByTestId('choice-trigger').click()
  await page.getByTestId('choice-option').filter({ hasText: label }).click()
}

test('the three settings, their status line, no toggle and no <select>', async ({ page }) => {
  await openGeneral(page)
  const sec = page.getByTestId('settings-general')
  await expect(sec.getByTestId('lang-toggle')).toHaveCount(0)
  await expect(sec.locator('select')).toHaveCount(0)
  await expect(page.getByTestId('settings-language').getByTestId('choice-trigger')).toHaveText('English')
  await expect(page.getByTestId('settings-theme').getByRole('radio')).toHaveText(['Day', 'Night'])
  await expect(page.getByTestId('settings-theme').getByRole('radio', { name: 'Day' })).toHaveAttribute('aria-checked', 'true')
  await expect(sec.locator('.grp-t')).toHaveText('Conversations')
  await expect(page.getByTestId('settings-skip-delete')).not.toBeChecked()
  await expect(page.getByTestId('settings-nav-general').locator('em')).toHaveText('English · Day')
})

test('language: waits for Save, then the whole app is in French', async ({ page }) => {
  await openGeneral(page)
  await pickLanguage(page, 'Français')
  await expect(page.getByTestId('settings-foot-text')).toHaveText('Unsaved changes')
  await expect(page.getByTestId('settings-nav-model').locator('b')).toHaveText('Model', { useInnerText: true }) // not yet
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden()
  expect((await stored(page)).language).toBe('fr')
  await page.getByTestId('open-settings').click()
  await expect(page.getByTestId('settings-title')).toHaveText('Général')
  await expect(page.getByTestId('settings-nav-general').locator('em')).toHaveText('Français · Jour')
})

test('language: Cancel keeps English', async ({ page }) => {
  await openGeneral(page)
  await pickLanguage(page, 'Français')
  await page.getByTestId('settings-cancel').click()
  await page.getByTestId('open-settings').click()
  await expect(page.getByTestId('settings-language').getByTestId('choice-trigger')).toHaveText('English')
  expect((await stored(page)).language).toBe('en')
})

test('theme: previews at once, Cancel restores it, Save keeps it', async ({ page }) => {
  await openGeneral(page)
  expect(await theme(page)).toBe('day')
  await page.getByTestId('settings-theme').getByRole('radio', { name: 'Night' }).click()
  expect(await theme(page)).toBe('night')
  await expect(page.getByTestId('settings-foot-text')).toHaveText('Unsaved changes')
  await expect(page.getByTestId('settings-nav-general').locator('em')).toHaveText('English · Night')
  await page.getByTestId('settings-cancel').click()
  expect(await theme(page)).toBe('day')
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-theme').getByRole('radio', { name: 'Night' }).click()
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden()
  await page.reload()
  await expect(page.getByTestId('composer-input')).toBeVisible()
  expect(await theme(page)).toBe('night')
})

test('theme: the topbar button still switches at once, and the panel shows it', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await completeOnboarding(page, PORT)
  await page.getByTestId('theme-btn').click()
  expect(await theme(page)).toBe('night')
  await page.getByTestId('open-settings').click()
  await expect(page.getByTestId('settings-theme').getByRole('radio', { name: 'Night' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('settings-leave')).toBeVisible() // opening changes nothing
})

test('delete without confirmation: waits for Save, then deleting asks nothing', async ({ page }) => {
  await openGeneral(page)
  await page.getByTestId('settings-skip-delete').check()
  await expect(page.getByTestId('settings-foot-text')).toHaveText('Unsaved changes')
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden()
  expect((await stored(page)).skipDeleteConfirm).toBe(true)
  // And back off: the row's label toggles it too (the whole row is the label).
  await page.getByTestId('open-settings').click()
  await expect(page.getByTestId('settings-skip-delete')).toBeChecked()
  await page.getByText('Delete without confirmation').click()
  await expect(page.getByTestId('settings-skip-delete')).not.toBeChecked()
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('settings')).toBeHidden()
  expect((await stored(page)).skipDeleteConfirm).toBe(false)
})

async function mockGeneral(context: BrowserContext) {
  const m = await openMockup(context, 'settings.html', DESKTOP)
  await m.locator('#btnSet').click()
  await expect(m.locator('[data-sec="general"]')).toBeVisible()
  return m
}

test('style vs settings.html: rows, choice field, segments, group title, switch', async ({ page, context }) => {
  await openGeneral(page)
  const m = await mockGeneral(context)
  await blurBoth(page, m)
  await page.mouse.move(1, 1)
  await m.mouse.move(1, 1)
  const sec = page.getByTestId('settings-general')
  const ms = m.locator('[data-sec="general"]')
  const diffs: string[] = []
  for (const [a, b, name, props] of [
    [sec.locator('.group').first(), ms.locator('.group').first(), 'group', [...BOX, 'width']],
    [page.getByTestId('settings-language').locator('xpath=ancestor::*[contains(@class,"row")][1]'), m.locator('#selLang').locator('xpath=ancestor::*[contains(@class,"row")][1]'), 'language row', [...BOX, 'min-height']],
    [page.getByTestId('settings-language').getByTestId('choice-trigger'), m.locator('#selLang'), 'language field', [...DEFAULT, 'height']],
    [page.getByTestId('settings-theme').locator('xpath=ancestor::*[contains(@class,"row")][1]'), m.locator('[data-seg="theme"]').locator('xpath=ancestor::*[contains(@class,"row")][1]'), 'appearance row', BOX],
    [page.getByTestId('settings-theme'), m.locator('[data-seg="theme"]'), 'segments', [...BOX, ...SIZE]],
    [page.getByTestId('settings-theme').getByRole('radio').first(), m.locator('[data-seg="theme"] button').first(), 'segment', DEFAULT],
    [sec.locator('.grp-t'), ms.locator('.grp-t'), 'group title', [...TEXT, 'margin-top', 'margin-bottom', 'padding-left']],
    [page.getByTestId('settings-skip-delete'), m.locator('#tglDel'), 'switch', [...BOX, 'width', 'height']],
    [sec.locator('.group').nth(1).locator('b'), ms.locator('.group').nth(1).locator('b'), 'switch label', TEXT],
    [sec.locator('.group').nth(1).locator('small'), ms.locator('.group').nth(1).locator('small'), 'switch help', TEXT],
  ] as const) {
    for (const d of await styleDiff(a.first(), b.first(), [...props])) diffs.push(`${name} — ${d}`)
  }
  expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  await expect(sec.locator('.group').nth(1).locator('b')).toHaveText('Delete without confirmation')
  await expect(sec.locator('.group').nth(1).locator('small')).toHaveText('Conversations are deleted on the first tap.')
  await expect(sec.getByText('Appearance')).toBeVisible()
})
