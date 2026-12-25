// Layout of the bars, measured. The other specs check that elements EXIST;
// these check that they are where e2e/mockups/bars.html puts them.
//
// One describe block per group:
//   npm run test:e2e -- ui-bars-layout -g "menu"
// Never loosen a number here to make a test pass: fix the screen.
import { test, expect, type ChildProcess, type Locator, type Page } from '@playwright/test'
import { startStub } from '../helpers/stub'
import { openSidebar, seedApp } from '../helpers/seed'
import { workerPort } from '../helpers/ports'
import { settle } from '../helpers/settle'

const PORT = workerPort(8793)
const DESKTOP = { width: 1280, height: 844 }
const MOBILE = { width: 390, height: 844 }
let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

const box = async (l: Locator) => (await l.boundingBox())!
const css = (l: Locator, p: string) => l.evaluate((e, p) => getComputedStyle(e).getPropertyValue(p), p)
/** The open menu: the surface the user sees, whatever its inner role. */
const surface = (page: Page) => page.locator('.menu-panel:visible, .cf-panel:visible, .modal:visible').last()

async function start(page: Page, size: typeof DESKTOP, opts: Parameters<typeof seedApp>[3] = {}) {
  await page.setViewportSize(size)
  await seedApp(page, '/', PORT, opts)
}
async function expectInsideScreen(page: Page, l: Locator) {
  await expect(l).toBeVisible()
  await settle(page)
  const b = await box(l)
  const v = page.viewportSize()!
  expect(b.x, 'left edge').toBeGreaterThanOrEqual(0)
  expect(b.y, 'top edge').toBeGreaterThanOrEqual(0)
  expect(b.x + b.width, 'right edge').toBeLessThanOrEqual(v.width + 1)
  expect(b.y + b.height, 'bottom edge').toBeLessThanOrEqual(v.height + 1)
}
/** Nothing cuts the element: its four corners are really painted on top. */
async function expectNotClipped(l: Locator) {
  const hidden = await l.evaluate((e) => {
    const r = e.getBoundingClientRect()
    const pts = [[r.left + 14, r.top + 14], [r.right - 14, r.top + 14], [r.left + 14, r.bottom - 14], [r.right - 14, r.bottom - 14]]
    return pts.filter(([x, y]) => { const t = document.elementFromPoint(x, y); return !t || !e.contains(t) }).length
  })
  expect(hidden, 'corners of the panel that are cut or covered').toBe(0)
}
async function expectBottomSheet(page: Page, l: Locator) {
  await expect(l).toBeVisible()
  await settle(page)
  const b = await box(l)
  const v = page.viewportSize()!
  expect(Math.round(b.x), 'sheet starts at the left edge').toBe(0)
  expect(Math.round(b.width), 'sheet is as wide as the screen').toBe(v.width)
  expect(Math.abs(b.y + b.height - v.height), 'sheet touches the bottom').toBeLessThanOrEqual(1)
  expect(b.y, 'sheet is not full height').toBeGreaterThan(90)
}
async function expectPageNotMoved(page: Page) {
  const top = await page.evaluate(() => [document.querySelector('.app')!.getBoundingClientRect().top, document.scrollingElement!.scrollTop])
  expect(top, 'the page must not move when a menu opens').toEqual([0, 0])
}
const openers: Record<string, (p: Page) => Promise<void>> = {
  conversation: async (p) => { await openSidebar(p); await p.getByTestId('conv-menu').nth(1).click() },
  title: async (p) => { await p.getByTestId('ctx').click() },
  model: async (p) => { await p.getByTestId('model-trigger').click() },
}

test.describe('U1 menus', () => {
  for (const [name, open] of Object.entries(openers)) {
    test(`desktop: the ${name} menu is whole and on screen`, async ({ page }) => {
      await start(page, DESKTOP)
      await open(page)
      const s = surface(page)
      await expectInsideScreen(page, s)
      await expectNotClipped(s)
      await expectPageNotMoved(page)
    })
    test(`mobile: the ${name} menu is a bottom sheet`, async ({ page }) => {
      await start(page, MOBILE)
      await open(page)
      await expectBottomSheet(page, surface(page))
      await expectPageNotMoved(page)
    })
  }
  test('desktop: opening a conversation menu does not resize its row', async ({ page }) => {
    await start(page, DESKTOP)
    const row = page.locator('.it', { has: page.getByTestId('conv-c2') })
    const before = await box(row)
    await row.hover()
    await row.getByTestId('conv-menu').click()
    await settle(page)
    expect(await box(row)).toEqual(before)
  })
  test('desktop: the model menu opens above its button', async ({ page }) => {
    await start(page, DESKTOP)
    const b = await box(page.getByTestId('model-trigger'))
    await openers.model(page)
    await settle(page)
    const m = await box(surface(page))
    expect(m.y + m.height).toBeLessThanOrEqual(b.y + 1)
  })
  test('desktop: Escape closes the menu and focus returns to its button', async ({ page }) => {
    await start(page, DESKTOP)
    await openers.title(page)
    await page.keyboard.press('Escape')
    await expect(page.locator('.menu-panel:visible')).toHaveCount(0)
    await expect(page.getByTestId('ctx')).toBeFocused()
  })
})

test.describe('U2 icons', () => {
  test('every project row has the same round icon (.wi-ico)', async ({ page }) => {
    await start(page, DESKTOP)
    const rows = page.getByTestId('project')
    const sizes = new Set<string>()
    for (let i = 0; i < await rows.count(); i++) {
      const icon = rows.nth(i).locator('.wi-ico')
      await expect(icon, `row ${i}`).toHaveCount(1)
      const b = await box(icon)
      expect(Math.round(b.width), `row ${i}: round`).toBe(Math.round(b.height))
      expect(b.width, `row ${i}: mockup size 22px`).toBeGreaterThanOrEqual(18)
      expect(b.width, `row ${i}: mockup size 22px`).toBeLessThanOrEqual(24)
      sizes.add(`${Math.round(b.width)}`)
    }
    expect(sizes.size, 'all rows have the same icon size').toBe(1)
  })
  test('only Clea carries the quill; other projects carry folders', async ({ page }) => {
    await start(page, DESKTOP)
    const rows = page.getByTestId('project')
    await expect(rows.nth(0).locator('.wi-quill')).toHaveCount(1)
    for (let i = 1; i < await rows.count(); i++) {
      await expect(rows.nth(i).locator('.wi-quill')).toHaveCount(0)
      await expect(rows.nth(i).locator('.wi-ico svg')).toHaveCount(1)
    }
  })
  for (const [n, size] of [['desktop', DESKTOP], ['mobile', MOBILE]] as const) {
    test(`${n}: the topbar project icon is small and the bar keeps its height`, async ({ page }) => {
      await start(page, size)
      const icon = await box(page.getByTestId('project-chip'))
      expect(icon.width).toBeLessThanOrEqual(18)
      expect(icon.height).toBeLessThanOrEqual(18)
      expect((await box(page.locator('.topbar'))).height).toBeLessThanOrEqual(64)
      const name = page.getByTestId('project-name')
      expect(await name.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), 'project name is not cut').toBe(true)
    })
  }
  for (const id of ['ctx', 'model-trigger']) {
    test(`the arrow of ${id} points down`, async ({ page }) => {
      await start(page, DESKTOP)
      const d = await page.getByTestId(id).locator('svg').last().evaluate((s) => {
        const p = s.querySelector('path')!
        const m = p.getScreenCTM()!
        const len = p.getTotalLength()
        const at = (f: number) => p.getPointAtLength(len * f).matrixTransform(m)
        const [a, mid, z] = [at(0), at(0.5), at(1)]
        return { down: mid.y - (a.y + z.y) / 2, side: Math.abs(mid.x - (a.x + z.x) / 2) }
      })
      expect(d.down, 'the tip is below the two ends').toBeGreaterThan(1)
      expect(d.side, 'the tip is centered').toBeLessThan(1)
    })
  }
  test('"All projects" rows use the same round icon', async ({ page }) => {
    await start(page, DESKTOP)
    await page.getByTestId('all-projects-btn').click()
    const panel = page.getByRole('dialog').last()
    await expect(panel.locator('.wi-ico')).toHaveCount(9)
  })
})

test.describe('U3 styles and sizes', () => {
  test('section titles of the sidebar use the UI font', async ({ page }) => {
    await start(page, DESKTOP)
    for (const l of await page.locator('.sidebar .sb-t').all()) expect(await css(l, 'font-family')).toMatch(/^"Newsreader Variable"/)
  })
  test('the focused composer has one frame, not two', async ({ page }) => {
    await start(page, DESKTOP)
    const ta = page.getByTestId('composer-input')
    await ta.focus()
    await settle(page)
    expect(await css(ta, 'box-shadow')).toBe('none')
    expect(await css(ta, 'border-top-width')).toBe('0px')
    expect(await css(ta, 'outline-style')).toBe('none')
  })
  test('the wiki button "new" is readable', async ({ page }) => {
    await start(page, DESKTOP)
    await page.getByTestId('open-wiki').click()
    const b = page.getByTestId('wiki-new')
    for (const hover of [false, true]) {
      if (hover) { await b.hover(); await settle(page) }
      expect(await css(b, 'color'), hover ? 'hover' : 'rest').not.toBe(await css(b, 'background-color'))
    }
  })
  test('the main button of a dialog uses --cta', async ({ page }) => {
    await start(page, DESKTOP, { projects: 2, active: 'root' })
    await page.getByTestId('all-projects-btn').click()
    const cta = await page.evaluate(() => {
      const d = document.createElement('div')
      d.style.background = 'var(--cta)'
      document.body.append(d)
      const c = getComputedStyle(d).backgroundColor
      d.remove()
      return c
    })
    const main = page.locator('.modal-actions button').last()
    await page.mouse.move(0, 0)
    await settle(page)
    expect(await css(main, 'background-color')).toBe(cta)
  })
  test('mobile: buttons of the bars are at least 44px', async ({ page }) => {
    await start(page, MOBILE)
    for (const id of ['menu-btn', 'ctx', 'open-wiki', 'theme-btn', 'new-conversation-top', 'model-trigger']) {
      const b = await box(page.getByTestId(id))
      expect(Math.round(Math.min(b.width, b.height)), id).toBeGreaterThanOrEqual(44)
    }
    await openSidebar(page)
    for (const id of ['collapse-sidebar', 'new-conversation', 'new-confidential', 'project-gear', 'conv-menu', 'open-settings']) {
      const b = await box(page.getByTestId(id).first())
      expect(Math.round(Math.min(b.width, b.height)), id).toBeGreaterThanOrEqual(44)
    }
  })
  test('mobile 320: nothing overflows sideways', async ({ page }) => {
    await start(page, { width: 320, height: 640 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  })
})

test.describe('U4 all projects', () => {
  test('it is the house dialog, and Escape closes it', async ({ page }) => {
    await start(page, DESKTOP)
    await page.getByTestId('all-projects-btn').click()
    await expect(page.locator('.modal:visible')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })
  test('focus enters the dialog and comes back', async ({ page }) => {
    await start(page, DESKTOP)
    await page.getByTestId('all-projects-btn').click()
    await settle(page)
    expect(await page.evaluate(() => !!document.activeElement?.closest('[role=dialog]'))).toBe(true)
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('all-projects-btn')).toBeFocused()
  })
  test('mobile: bottom sheet with full-width buttons', async ({ page }) => {
    await start(page, MOBILE)
    await openSidebar(page)
    await page.getByTestId('all-projects-btn').click()
    await expectBottomSheet(page, page.locator('.modal:visible'))
    for (const id of ['all-projects-close', 'all-projects-new']) {
      const b = await box(page.getByTestId(id))
      expect(b.height, id).toBeGreaterThanOrEqual(44)
      expect(b.width, id).toBeGreaterThanOrEqual(300)
    }
  })
})

test.describe('U4b dialogs', () => {
  const newProject = async (page: Page) => {
    await start(page, DESKTOP, { projects: 2, active: 'root' })
    await page.getByTestId('all-projects-btn').click()
    return page.locator('.modal:visible')
  }
  test('dialog titles use the display font (Fraunces), like the mockup sheets', async ({ page }) => {
    const d = await newProject(page)
    expect(await css(d.locator('.modal-title'), 'font-family')).toMatch(/^"Fraunces Variable"/)
  })
  test('"new project": a visible "Name" label, no placeholder, and "Create"', async ({ page }) => {
    const d = await newProject(page)
    const input = d.getByTestId('modal-input')
    const id = await input.getAttribute('id')
    expect(id, 'the field has an id for its label').toBeTruthy()
    await expect(d.locator(`label[for="${id}"]`)).toHaveText('Name')
    expect(await input.getAttribute('placeholder') ?? '').toBe('')
    await expect(d.getByTestId('modal-confirm')).toHaveText('Create')
  })
  test('"new project": an empty name says so and keeps the dialog open', async ({ page }) => {
    const d = await newProject(page)
    await d.getByTestId('modal-confirm').click()
    await expect(d).toBeVisible()
    await expect(d.getByRole('alert')).toHaveText('Enter a name.')
    await expect(d.getByTestId('modal-input')).toBeFocused()
  })
  test('"rename": a "Title" label and "Rename"', async ({ page }) => {
    await start(page, DESKTOP)
    await page.getByTestId('ctx').click()
    await page.getByTestId('ctx-rename').click()
    const d = page.locator('.modal:visible')
    const id = await d.getByTestId('modal-input').getAttribute('id')
    await expect(d.locator(`label[for="${id}"]`)).toHaveText('Title')
    await expect(d.getByTestId('modal-confirm')).toHaveText('Rename')
  })
  test('secondary buttons look like the mockup: bordered, weight 600, ui size', async ({ page }) => {
    const d = await newProject(page)
    const b = d.getByTestId('modal-cancel')
    expect(await css(b, 'font-weight')).toBe('600')
    expect(await css(b, 'font-size')).toBe('15px')
    expect(await css(b, 'border-top-style')).toBe('solid')
    expect(await css(b, 'border-top-width')).toBe('1px')
  })
  test('leaving a confidential chat: three stacked buttons, the red one filled', async ({ page }) => {
    await start(page, DESKTOP)
    await page.getByTestId('new-confidential').click()
    await page.getByTestId('composer-input').fill('secret')
    await page.getByTestId('send-btn').click()
    await expect(page.getByTestId('msg-assistant')).toContainText('secret')
    await page.getByTestId('new-conversation').click()
    const d = page.getByTestId('leave-conf-dialog').locator('.modal')
    // Measure after the opening animation (it scales the sheet).
    await d.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
    const [save, drop, stay] = [d.getByTestId('modal-confirm'), d.getByTestId('modal-middle'), d.getByTestId('modal-cancel')]
    const [a, m, c] = [await box(save), await box(drop), await box(stay)]
    expect(a.y, 'save on top').toBeLessThan(m.y)
    expect(m.y, 'leave in the middle').toBeLessThan(c.y)
    expect(Math.round(a.width), 'full width').toBe(Math.round(m.width))
    expect(Math.round(c.width), 'full width').toBe(Math.round(m.width))
    expect(await css(drop, 'background-color'), 'the red button is filled').not.toBe('rgba(0, 0, 0, 0)')
    expect(await css(drop, 'color'), 'on-identity text on accent').toBe('rgb(247, 244, 238)')
  })
})

test.describe('U5 confidential and wiki', () => {
  const confidential = async (page: Page, text: string | null) => {
    await start(page, DESKTOP)
    await page.getByTestId('new-confidential').click()
    if (!text) return
    await page.getByTestId('composer-input').fill(text)
    await page.getByTestId('send-btn').click()
    await expect(page.getByTestId('msg-assistant')).toContainText(text)
    await expect(page.getByTestId('send-btn')).toBeVisible()
  }
  test('project settings open over a confidential chat without leaving it', async ({ page }) => {
    await confidential(page, 'secret')
    await page.getByTestId('project-gear').first().click()
    await expect(page.getByTestId('project-settings')).toBeVisible()
    await expect(page.getByTestId('leave-conf-dialog')).toHaveCount(0)
    await page.getByTestId('settings-close').click()
    await expect(page.getByTestId('msg-user')).toContainText('secret')
    await expect(page.getByTestId('confidential-strip')).toBeVisible()
  })
  test('project settings do not drop an empty confidential chat either', async ({ page }) => {
    await confidential(page, null)
    await page.getByTestId('project-gear').first().click()
    await page.getByTestId('settings-close').click()
    await expect(page.getByTestId('confidential-strip')).toBeVisible()
  })
  test('app settings do not ask to leave a confidential chat', async ({ page }) => {
    await confidential(page, 'secret')
    await page.getByTestId('open-settings').click()
    await expect(page.getByTestId('settings')).toBeVisible()
    await page.getByTestId('close-settings').click()
    await expect(page.getByTestId('msg-user')).toContainText('secret')
  })
  test('app settings open over the chat: the draft survives', async ({ page }) => {
    await start(page, DESKTOP)
    await page.getByTestId('composer-input').fill('half-written draft')
    await page.getByTestId('open-settings').click()
    await expect(page.getByTestId('settings')).toBeVisible()
    await page.getByTestId('close-settings').click()
    await expect(page.getByTestId('composer-input')).toHaveValue('half-written draft')
  })
  test('the hidden chat ignores keys, the settings still get them all', async ({ page }) => {
    await start(page, DESKTOP)
    const convs = await page.locator('[data-testid^="conv-"]').count()
    await page.getByTestId('open-settings').click()
    await page.getByTestId('settings-nav-model').click()
    const url = page.getByTestId('endpoint-url')
    await url.click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('http://other.example/v1')
    await expect(url, 'select all works in a settings field').toHaveValue('http://other.example/v1')
    await page.keyboard.press('ControlOrMeta+Shift+o')
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('Escape')
    // The field was changed: closing asks first (settings);
    // seedApp runs the app in English.
    await page.getByTestId('modal').getByRole('button', { name: 'Discard' }).click()
    await expect(page.getByTestId('settings'), 'Escape outside a field closes the settings').toBeHidden()
    await expect(page.locator('[data-testid^="conv-"]'), 'no conversation created behind the settings').toHaveCount(convs)
  })
  for (const [name, id] of [['a new conversation', 'new-conversation'], ['a conversation', 'conv-c3']] as const) {
    test(`opening ${name} closes the wiki`, async ({ page }) => {
      await start(page, DESKTOP)
      await page.getByTestId('open-wiki').click()
      await page.getByTestId(id).click()
      await expect(page.getByTestId('wiki')).toHaveCount(0)
      await expect(page.getByTestId('composer-input')).toBeVisible()
    })
  }
  test('switching project keeps the wiki open', async ({ page }) => {
    await start(page, DESKTOP)
    await page.getByTestId('open-wiki').click()
    await page.getByTestId('project').filter({ hasText: 'Website redesign' }).click()
    await expect(page.getByTestId('wiki')).toContainText('Website redesign')
  })
})

test.describe('U6 phone Back', () => {
  const back = async (page: Page) => { await page.goBack(); await settle(page) }
  const still = async (page: Page) => {
    expect(page.url(), 'Back must not leave the app').not.toBe('about:blank')
    await expect(page.locator('.app')).toBeVisible()
  }
  const begin = async (page: Page) => { await page.goto('about:blank'); await start(page, MOBILE) }
  test('closes the sidebar', async ({ page }) => {
    await begin(page)
    await openSidebar(page)
    await back(page)
    await still(page)
    await expect(page.locator('.app')).toHaveClass(/side-collapsed/)
  })
  test('closes a menu', async ({ page }) => {
    await begin(page)
    await openers.title(page)
    await back(page)
    await still(page)
    await expect(surface(page)).toHaveCount(0)
  })
  test('closes the project settings', async ({ page }) => {
    await begin(page)
    await openSidebar(page)
    await page.getByTestId('project-gear').first().click()
    await back(page)
    await still(page)
    await expect(page.getByTestId('project-settings')).toHaveCount(0)
  })
  test('closes the wiki', async ({ page }) => {
    await begin(page)
    await page.getByTestId('open-wiki').click()
    await back(page)
    await still(page)
    await expect(page.getByTestId('wiki')).toHaveCount(0)
  })
  test('closes only the top level: a dialog, then the sidebar', async ({ page }) => {
    await begin(page)
    await openSidebar(page)
    await page.getByTestId('conv-menu').nth(1).click()
    await back(page)
    await still(page)
    await expect(page.locator('.app')).not.toHaveClass(/side-collapsed/)
    await back(page)
    await still(page)
    await expect(page.locator('.app')).toHaveClass(/side-collapsed/)
  })
  test('closes the app settings, the chat is still there', async ({ page }) => {
    await begin(page)
    await openSidebar(page)
    await page.getByTestId('open-settings').click()
    await expect(page.getByTestId('settings')).toBeVisible()
    await back(page)
    await still(page)
    await expect(page.getByTestId('settings')).toBeHidden()
    await expect(page.getByTestId('composer-input')).toBeVisible()
  })
  test('a menu that opens a dialog: one Back closes the dialog, the next the sidebar', async ({ page }) => {
    await begin(page)
    await openSidebar(page)
    await page.getByTestId('conv-menu').nth(1).click()
    await page.getByTestId('conv-rename').click()
    await expect(page.locator('.modal:visible')).toHaveCount(1)
    await back(page)
    await still(page)
    await expect(page.locator('.modal:visible'), 'the dialog is closed').toHaveCount(0)
    await expect(page.locator('.app'), 'the sidebar is still open').not.toHaveClass(/side-collapsed/)
    await back(page)
    await still(page)
    await expect(page.locator('.app')).toHaveClass(/side-collapsed/)
  })
  test('a layer closed by its own button leaves no entry behind', async ({ page }) => {
    await begin(page)
    for (let i = 0; i < 3; i++) {
      await openSidebar(page)
      await page.locator('.scrim').click({ position: { x: 370, y: 400 } })
      await expect(page.locator('.app')).toHaveClass(/side-collapsed/)
      await page.getByTestId('open-wiki').click()
      await page.getByTestId('wiki-back').click()
      await expect(page.getByTestId('wiki')).toHaveCount(0)
    }
    await settle(page)
    // Nothing is open: one Back leaves the app, as it did before any layer.
    await page.goBack()
    await expect(page).toHaveURL('about:blank')
  })
})

test.describe('U6b Back in a confidential chat', () => {
  const begin = async (page: Page) => {
    await page.goto('about:blank')
    await start(page, MOBILE)
    await openSidebar(page)
    await page.getByTestId('new-confidential').click()
    await page.getByTestId('composer-input').fill('secret')
    await page.getByTestId('send-btn').click()
    await expect(page.getByTestId('msg-assistant')).toContainText('secret')
    await expect(page.getByTestId('send-btn')).toBeVisible()
    await settle(page)
  }
  const back = async (page: Page) => { await page.goBack(); await settle(page) }
  test('Back asks before leaving; "Stay" keeps the chat, and asks again next time', async ({ page }) => {
    await begin(page)
    for (let i = 0; i < 2; i++) {
      await back(page)
      expect(page.url(), 'Back must not leave the app yet').not.toBe('about:blank')
      const d = page.getByTestId('leave-conf-dialog')
      await expect(d).toBeVisible()
      await d.getByTestId('modal-cancel').click()
      await expect(d).toHaveCount(0)
      await expect(page.getByTestId('msg-user')).toContainText('secret')
      await settle(page)
    }
  })
  test('Back on the leave dialog closes it, like "Stay"', async ({ page }) => {
    await begin(page)
    await back(page)
    await expect(page.getByTestId('leave-conf-dialog')).toBeVisible()
    await back(page)
    expect(page.url()).not.toBe('about:blank')
    await expect(page.getByTestId('leave-conf-dialog')).toHaveCount(0)
    await expect(page.getByTestId('confidential-strip')).toBeVisible()
  })
  // On a phone: Back then "Leave without saving" lands on a new
  // conversation of the current project (as the "New conversation"
  // button). An installed app often has no page before it to go back to.
  test('"Leave without saving" lands on a new conversation; the next Back leaves', async ({ page }) => {
    await begin(page)
    await back(page)
    await page.getByTestId('leave-conf-dialog').getByTestId('modal-middle').click()
    expect(page.url()).not.toBe('about:blank')
    await expect(page.getByTestId('composer-input')).toBeVisible()
    await expect(page.getByTestId('msg-user')).toHaveCount(0)
    await expect(page.getByTestId('confidential-strip')).toHaveCount(0)
    await expect(page.getByTestId('project-name')).toHaveText('Studio Meridian')
    await settle(page)
    await page.goBack()
    await expect(page).toHaveURL('about:blank')
  })
  test('"Save to Studio Meridian" also lands on a new conversation, the chat is saved', async ({ page }) => {
    await begin(page)
    await back(page)
    await page.getByTestId('leave-conf-dialog').getByTestId('modal-confirm').click()
    await expect(page.getByTestId('composer-input')).toBeVisible()
    await expect(page.getByTestId('msg-user')).toHaveCount(0)
    await openSidebar(page)
    await expect(page.getByTestId('conv-list')).toContainText('secret')
  })
  test('an empty confidential chat does not ask: Back leaves', async ({ page }) => {
    await page.goto('about:blank')
    await start(page, MOBILE)
    await openSidebar(page)
    await page.getByTestId('new-confidential').click()
    await settle(page)
    await page.goBack()
    await expect(page).toHaveURL('about:blank')
  })
  test('a normal leave removes the guard: no Back that does nothing', async ({ page }) => {
    await begin(page)
    await openSidebar(page)
    await page.getByTestId('new-conversation').click()
    await page.getByTestId('leave-conf-dialog').getByTestId('modal-middle').click()
    await expect(page.getByTestId('confidential-strip')).toHaveCount(0)
    await settle(page)
    await page.goBack()
    await expect(page).toHaveURL('about:blank')
  })
})

// Values read in bars.html: button { color: var(--ink) }, .btn 48px
// under 720px, .sheet .find input { background: var(--bg-raised);
// border-color: var(--line-2) }, the active project row in --ink at weight
// 400 (only the check mark is orange), and the leave sheet's two
// paragraphs (warning, then saveNote()).
/** A token as the browser computes it, to compare with a computed color. */
const token = (page: Page, name: string, prop = 'color') => page.evaluate(([name, prop]) => {
  const e = document.createElement('div')
  e.style.setProperty(prop, `var(${name})`)
  document.body.append(e)
  const v = getComputedStyle(e).getPropertyValue(prop)
  e.remove()
  return v
}, [name, prop] as const)

test.describe('U4c dialog details', () => {
  test('secondary buttons have --ink text, not --ink-2', async ({ page }) => {
    await start(page, DESKTOP, { projects: 2, active: 'root' })
    await page.getByTestId('all-projects-btn').click()
    const d = page.locator('.modal:visible')
    expect(await css(d.getByTestId('modal-cancel'), 'color')).toBe(await token(page, '--ink'))
  })
  test('leaving a confidential chat: the warning and the save note are two paragraphs', async ({ page }) => {
    await start(page, DESKTOP)
    await page.getByTestId('new-confidential').click()
    await page.getByTestId('composer-input').fill('secret')
    await page.getByTestId('send-btn').click()
    await expect(page.getByTestId('msg-assistant')).toContainText('secret')
    await page.getByTestId('new-conversation').click()
    const ps = page.getByTestId('leave-conf-dialog').locator('.modal p')
    await expect(ps).toHaveCount(2)
    await expect(ps.nth(0)).toHaveText('Without saving, its messages will be permanently lost.')
    await expect(ps.nth(1)).toContainText('Saved')
  })
  test('mobile: dialog buttons are 48px tall', async ({ page }) => {
    await start(page, MOBILE)
    await openSidebar(page)
    await page.getByTestId('all-projects-btn').click()
    for (const id of ['all-projects-close', 'all-projects-new']) {
      expect((await box(page.getByTestId(id))).height, id).toBeGreaterThanOrEqual(48)
    }
  })
  test('All projects: names stay --ink, even hovered; the search field is the sheet one', async ({ page }) => {
    // Mobile: there the dialog opens with the active row under the focus.
    await start(page, MOBILE)
    await openSidebar(page)
    await page.getByTestId('all-projects-btn').click()
    const d = page.locator('.modal:visible')
    const name = d.locator('.pr-row .mi', { hasText: 'Studio Meridian' }).locator('.tx')
    expect.soft(await css(name, 'color'), 'active name color').toBe(await token(page, '--ink'))
    // Hovered, a row stays --ink too (the global button:hover is orange).
    await d.locator('.pr-row .mi', { hasText: 'Website redesign' }).hover()
    await settle(page) // color transition
    expect.soft(await css(d.locator('.pr-row .mi', { hasText: 'Website redesign' }).locator('.tx'), 'color'), 'hovered row color').toBe(await token(page, '--ink'))
    expect.soft(await css(name, 'font-weight'), 'active name weight').toBe('400')
    const q = d.getByTestId('all-projects-search')
    expect.soft(await css(q, 'border-top-style'), 'search border').toBe('solid')
    expect.soft(await css(q, 'border-top-width'), 'search border').toBe('1px')
    expect.soft(await css(q, 'border-top-color'), 'search border').toBe(await token(page, '--line-2', 'border-top-color'))
    expect.soft(await css(q, 'background-color'), 'search background').toBe(await token(page, '--bg-raised', 'background-color'))
  })
})
