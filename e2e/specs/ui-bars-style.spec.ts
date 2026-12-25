// The bars (sidebar, topbar, composer frame, menus, dialogs) against
// e2e/mockups/bars.html, by computed style (helpers/
// style-compare.ts). Regression guard for the bars review:
// each state is reached on both sides, then pairs of
// elements are compared property by property.
//
// KNOWN lists the differences that are decided or scheduled, each with
// its reason; anything else fails the test with "pair — prop: app X ≠
// mockup Y".
import { test, expect, type ChildProcess, type Locator, type Page } from '@playwright/test'
import { startStub } from '../helpers/stub'
import { seedApp, openSidebar } from '../helpers/seed'
import { workerPort } from '../helpers/ports'
import { settle } from '../helpers/settle'
import { openMockup, styleDiff, blurBoth, BOX, TEXT, DEFAULT, SIZE } from '../helpers/style-compare'

const PORT = workerPort(8789)
const DESKTOP = { width: 1280, height: 844 }
const MOBILE = { width: 390, height: 844 }
let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

/** "pair name — property" → why the app differs on purpose (or when it will be fixed). */
// No known difference left. Add a line here only for a difference
// that is kept on purpose.
const KNOWN: Record<string, string> = {}

type Pair = [name: string, app: Locator, mock: Locator, props?: string[]]

async function sides(page: Page, context: Parameters<typeof openMockup>[0], size = DESKTOP) {
  await page.setViewportSize(size)
  await seedApp(page, '/', PORT)
  const mock = await openMockup(context, 'bars.html', size)
  await blurBoth(page, mock)
  return mock
}

async function check(pairs: Pair[], hover = false) {
  const diffs: string[] = []
  for (const [name, a, m, props] of pairs) {
    if (hover) {
      await a.first().hover()
      await m.first().hover()
      for (const l of [a, m]) await l.first().evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    }
    for (const d of await styleDiff(a.first(), m.first(), props)) {
      const key = `${name} — ${d.split(':')[0]}`
      if (!KNOWN[key]) diffs.push(`${name} — ${d}`)
    }
  }
  expect(diffs, 'computed styles that differ from bars.html').toEqual([])
}

const tid = (p: Page, id: string) => p.getByTestId(id)

test.describe('Bars style vs mockup', () => {
  test('desktop sidebar at rest', async ({ page, context }) => {
    const m = await sides(page, context)
    const proj = tid(page, 'proj-block')
    await blurBoth(page, m)
    await check([
      ['sidebar', page.locator('.sidebar'), m.locator('.sidebar'), [...BOX, 'width']],
      ['sidebar head', page.locator('.sb-head'), m.locator('.sb-head')],
      ['brand', page.locator('.brand'), m.locator('.brand')],
      ['brand name', page.locator('.brand b'), m.locator('.brand b')],
      ['new conversation', tid(page, 'new-conversation'), m.locator('#btnNew'), [...DEFAULT, 'height']],
      ['new confidential', tid(page, 'new-confidential'), m.locator('#btnLock'), [...DEFAULT, ...SIZE]],
      ['section title', page.locator('.sb-t').first(), m.locator('.sb-t').first()],
      ['active project row', proj.locator('.it.on'), m.locator('#projs .it.on')],
      ['active project button', proj.locator('.it.on .go'), m.locator('#projs .it.on .go'), [...DEFAULT, 'min-height']],
      ['project icon', proj.locator('.it.on .wi-ico'), m.locator('#projs .it.on .wi-ico'), [...BOX, ...SIZE, 'color']],
      ['project gear', proj.locator('.it.on .sub'), m.locator('#projs .it.on .sub'), [...DEFAULT, ...SIZE]],
      ['other project button', proj.locator('.it:not(.on):not(.quiet) .go'), m.locator('#projs .it:not(.on):not(.quiet) .go'), [...DEFAULT, 'min-height']],
      ['all projects button', tid(page, 'all-projects-btn'), m.locator('#btnAll'), [...DEFAULT, 'min-height']],
      ['search box', page.locator('.find').first(), m.locator('.find').first()],
      ['search field', tid(page, 'conv-search'), m.locator('#q')],
      ['day title', page.locator('.hg .sb-t').first(), m.locator('.hg .sb-t').first()],
      ['active conversation', page.locator('.hist .it.on .go'), m.locator('#hist .it.on .go'), [...DEFAULT, 'min-height']],
      ['other conversation', page.locator('.hist .it:not(.on) .go'), m.locator('#hist .it:not(.on) .go'), [...DEFAULT, 'min-height']],
      ['conversation "…"', page.locator('.hist .it.on .sub'), m.locator('#hist .it.on .sub'), [...BOX, ...SIZE]],
      ['settings button', tid(page, 'open-settings'), m.locator('#btnSet'), [...DEFAULT, 'min-height']],
    ])
  })

  test('desktop sidebar hovered rows', async ({ page, context }) => {
    const m = await sides(page, context)
    await blurBoth(page, m)
    await check([
      ['other project hovered', tid(page, 'proj-block').locator('.it:not(.on):not(.quiet) .go'), m.locator('#projs .it:not(.on):not(.quiet) .go')],
      ['other conversation hovered', page.locator('.hist .it:not(.on) .go'), m.locator('#hist .it:not(.on) .go')],
      ['new conversation hovered', tid(page, 'new-conversation'), m.locator('#btnNew')],
    ], true)
  })

  test('desktop topbar and composer', async ({ page, context }) => {
    const m = await sides(page, context)
    await blurBoth(page, m)
    await check([
      ['topbar', page.locator('.topbar'), m.locator('.topbar')],
      ['title button', tid(page, 'ctx'), m.locator('#ctx')],
      ['wiki button', tid(page, 'open-wiki'), m.locator('#btnWiki'), [...DEFAULT, 'height']],
      ['theme button', tid(page, 'theme-btn'), m.locator('#btnTheme'), [...BOX, ...SIZE, 'color']],
      ['composer', page.locator('.composer'), m.locator('.composer'), [...BOX, 'max-width']],
      ['composer field', tid(page, 'composer-input'), m.locator('#ta'), TEXT],
      ['model button', tid(page, 'model-trigger'), m.locator('#mdl')],
      ['send button', tid(page, 'send-btn'), m.locator('#send'), [...BOX, ...SIZE]],
    ])
  })

  test('desktop conversation menu', async ({ page, context }) => {
    const m = await sides(page, context)
    await page.locator('.hist .it.on').hover()
    await page.locator('.hist .it.on').getByTestId('conv-menu').click()
    await m.locator('#hist .it.on').hover()
    await m.locator('#hist .it.on .sub').click()
    await settle(page)
    await blurBoth(page, m)
    await check([
      ['menu', page.locator('.menu-panel:visible'), m.locator('.pop')],
      ['menu item', page.locator('.menu-panel:visible .mi').first(), m.locator('.pop .mi').first(), [...DEFAULT, 'min-height']],
      ['menu item icon', page.locator('.menu-panel:visible .mi svg').first(), m.locator('.pop .mi svg').first(), [...SIZE, 'color']],
      ['delete item', page.locator('.menu-panel:visible .mi.bad'), m.locator('.pop .mi.bad')],
    ])
  })

  test('desktop "All projects" sheet', async ({ page, context }) => {
    const m = await sides(page, context)
    await tid(page, 'all-projects-btn').click()
    await m.locator('#btnAll').click()
    await settle(page)
    await blurBoth(page, m)
    await check([
      ['sheet', page.locator('.modal'), m.locator('.sheet'), [...BOX, 'width']],
      ['sheet title', page.locator('.modal-title'), m.locator('.sheet h3')],
      ['search field', page.locator('.modal .find input'), m.locator('.sheet .find input')],
      ['project row', page.locator('.modal .pr-row .mi').nth(1), m.locator('.sheet .pr-row .mi').nth(1), [...DEFAULT, 'min-height']],
      ['active project row', page.locator('.modal .pr-row .mi[aria-pressed="true"]'), m.locator('.sheet .pr-row .mi[aria-pressed="true"]'), [...DEFAULT, 'min-height']],
      ['close button', page.locator('.modal-actions button').first(), m.locator('.sheet .acts .btn').first(), [...DEFAULT, 'height']],
    ])
  })

  test('desktop "new project" sheet', async ({ page, context }) => {
    const m = await sides(page, context)
    await tid(page, 'all-projects-btn').click()
    await tid(page, 'all-projects-new').click()
    await m.locator('#btnAll').click()
    await m.locator('#btnNp').click()
    await settle(page)
    // Both dialogs put the focus in the field; wait for it, then blur
    // (only one page really holds the focus).
    await expect(page.locator('.modal input[type="text"]')).toBeFocused()
    await blurBoth(page, m)
    await check([
      ['sheet title', page.locator('.modal-title'), m.locator('.sheet h3')],
      ['field label', page.locator('.modal label').first(), m.locator('.sheet .fld label')],
      // Border colors left out: the app dialog keeps its field focused
      // (focus ring color), and a background page never shows :focus.
      ['field', page.locator('.modal input[type="text"]'), m.locator('#nm'), [...TEXT, ...BOX.filter((p) => !/border-.*-color/.test(p))]],
      ['cancel', tid(page, 'modal-cancel'), m.locator('.sheet .acts .btn[data-no]'), [...DEFAULT, 'height']],
      ['create', tid(page, 'modal-confirm'), m.locator('.sheet .acts .btn.cta'), [...DEFAULT, 'height']],
    ])
  })

  test('confidential conversation', async ({ page, context }) => {
    const m = await sides(page, context)
    await tid(page, 'new-confidential').click()
    await tid(page, 'composer-input').fill('secret')
    await tid(page, 'send-btn').click()
    await tid(page, 'msg-assistant').waitFor()
    await m.locator('#btnLock').click()
    await m.locator('#ta').fill('secret')
    await m.locator('#send').click()
    await settle(page)
    await blurBoth(page, m)
    await check([
      ['confidential strip', tid(page, 'confidential-strip'), m.locator('#strip')],
      ['confidential row', page.locator('.hist .it.on .go'), m.locator('#hist .it.on .go'), [...DEFAULT, 'min-height']],
    ])
  })

  test('phone: sidebar, topbar and conversation menu', async ({ page, context }) => {
    const m = await sides(page, context, MOBILE)
    await blurBoth(page, m)
    await check([
      ['topbar', page.locator('.topbar'), m.locator('.topbar')],
      ['sidebar button', tid(page, 'menu-btn'), m.locator('#btnShow'), [...BOX, ...SIZE]],
      ['theme button', tid(page, 'theme-btn'), m.locator('#btnTheme'), [...BOX, ...SIZE]],
      ['composer', page.locator('.composer'), m.locator('.composer'), BOX],
      ['composer field', tid(page, 'composer-input'), m.locator('#ta'), TEXT],
    ])
    await openSidebar(page)
    await m.locator('#btnShow').click()
    await settle(page)
    await blurBoth(page, m)
    await check([
      ['sidebar', page.locator('.sidebar'), m.locator('.sidebar'), [...BOX, 'width']],
      ['phone new conversation', tid(page, 'new-conversation'), m.locator('#btnNew'), [...DEFAULT, 'height']],
      ['phone other conversation', page.locator('.hist .it:not(.on) .go'), m.locator('#hist .it:not(.on) .go'), [...DEFAULT, 'min-height']],
    ])
    await page.locator('.hist .it.on').getByTestId('conv-menu').click()
    await m.locator('#hist .it.on .sub').click()
    await settle(page)
    await blurBoth(page, m)
    await check([
      ['menu sheet', page.locator('.modal:visible, .menu-panel:visible').last(), m.locator('.sheet'), [...BOX, 'width']],
      ['menu item', page.locator('.mi:visible').first(), m.locator('.sheet .mi').first(), [...DEFAULT, 'min-height']],
    ])
  })
})
