// Brand kit 04, what the mockup comparison cannot see:
//   * the appearance chosen before the rename (light / dark) survives it;
//   * shadows are dark at night too (a light one is a glow);
//   * the first screen is the night one on a dark system, borders included;
//   * the paraphe ends the answer: on its last line, in the last item of a
//     list, and nowhere when the answer ends with a code block or a table;
//   * it stays when the answer's Markdown is drawn again, sits in
//     its own box, and lets go of the answers that left the screen.
import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub } from '../helpers/stub'
import { seedApp } from '../helpers/seed'
import { settle } from '../helpers/settle'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8830)
let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme)

test.describe('the stored appearance', () => {
  // The system says the opposite, so a lost choice cannot pass by luck.
  for (const [stored, system, expected] of [
    ['dark', 'light', 'night'],
    ['light', 'dark', 'day'],
    ['night', 'light', 'night'],
    ['day', 'dark', 'day'],
    [null, 'dark', 'night'],
    [null, 'light', 'day'],
  ] as const) {
    test(`${stored ?? 'nothing'} stored, system ${system}: ${expected}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: system })
      await seedApp(page, '/', PORT, { active: 'root', projects: 1 })
      await page.evaluate((v) => (v ? localStorage.setItem('clea-theme', v) : localStorage.removeItem('clea-theme')), stored)
      await page.reload()
      await page.getByTestId('composer-input').waitFor()
      expect(await theme(page)).toBe(expected)
    })
  }
})

test('first launch on a dark system: every color is the night one', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/')
  await page.getByTestId('settings-gate').waitFor()
  const wrong = await page.evaluate(() => {
    const tokens = [
      '--clea-bg', '--clea-surface', '--clea-text', '--clea-text-muted', '--clea-identity', '--clea-accent',
      '--clea-on-identity', '--clea-code-bg', '--clea-line', '--clea-line-2', '--clea-hover', '--clea-accent-soft',
      '--clea-menu-sh', '--card-sh', '--drawer-sh',
    ]
    const read = () => tokens.map((k) => getComputedStyle(document.documentElement).getPropertyValue(k))
    const shown = read()
    document.documentElement.dataset.theme = 'night'
    const night = read()
    return tokens.filter((_, i) => shown[i] !== night[i])
  })
  expect(wrong, 'tokens that keep their day value').toEqual([])
})

for (const name of ['day', 'night'] as const) {
  test(`${name}: every shadow is darker than the page`, async ({ page }) => {
    await seedApp(page, '/', PORT, { active: 'root', projects: 1 })
    const light = await page.evaluate((name) => {
      document.documentElement.dataset.theme = name
      const probe = document.body.appendChild(document.createElement('div'))
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
      // Perceived lightness of `color` painted over the page's background.
      const over = (...colors: string[]) => {
        for (const c of colors) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1) }
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      // Reduced motion gives everything a .001s transition: without this the
      // values read are the ones before it. (Same reason not to read the body.)
      probe.style.setProperty('transition', 'none', 'important')
      probe.style.background = 'var(--clea-bg)'
      const bg = getComputedStyle(probe).backgroundColor
      const out: string[] = []
      for (const token of ['--menu-sh', '--drawer-sh', '--card-sh']) {
        probe.style.boxShadow = `var(${token})`
        const colors = getComputedStyle(probe).boxShadow.match(/(?:rgba?|color|oklab|oklch)\([^)]*\)/g) ?? []
        if (!colors.length) out.push(`${token}: no color read`)
        for (const c of colors) if (over(bg, c) > over(bg)) out.push(`${token}: ${c}`)
      }
      probe.remove()
      return out
    }, name)
    expect(light, 'shadows lighter than the page').toEqual([])
  })
}

test.describe('the paraphe', () => {
  const ANSWER = 'A note:\n\n```md\n# Title\n```\n\nThe last paragraph.'

  test('stays when a preview opens and closes', async ({ page }) => {
    await seedApp(page, '/', PORT, { answer: ANSWER })
    const mark = page.getByTestId('msg-assistant').last().locator('.clea-paraph')
    await expect(mark).toBeVisible()
    await page.locator('[data-pv="preview"]').first().click()
    await expect(page.locator('.pv-md')).toBeVisible()
    await expect(mark, 'preview open').toBeVisible()
    await page.locator('[data-pv="code"]').first().click()
    await expect(page.locator('.pv-md')).toBeHidden()
    await expect(mark, 'preview closed').toBeVisible()
  })

  for (const [name, answer, last] of [
    ['a paragraph', 'Bring:\n\n- the contract\n\nSee you there.', 'See you there.'],
    ['a list', 'Bring:\n\n- the contract\n- a pen', 'a pen'],
    ['a numbered list', 'Then:\n\n1. read\n2. sign', 'sign'],
    ['a list with blank lines', 'Bring:\n\n- the contract\n\n- a pen', 'a pen'],
    ['a nested list', 'Bring:\n\n- papers\n  - the contract\n  - the figures', 'the figures'],
    ['a list alone', '- the contract\n- a pen', 'a pen'],
  ] as const) {
    test(`ends an answer that ends with ${name}`, async ({ page }) => {
      await seedApp(page, '/', PORT, { answer })
      const md = page.getByTestId('msg-assistant').last().locator('.markdown')
      const mark = md.locator('.clea-paraph')
      await expect(mark).toHaveCount(1)
      await expect(mark).toBeVisible()
      // On the last line: beside its text, inside the column.
      const line = (await md.getByText(last, { exact: true }).last().boundingBox())!
      const box = (await mark.boundingBox())!
      const column = (await md.boundingBox())!
      const middle = box.y + box.height / 2
      expect(middle, 'not above the last line').toBeGreaterThan(line.y)
      expect(middle, 'not under the last line').toBeLessThan(line.y + line.height)
      expect(box.x + box.width, 'inside the column').toBeLessThanOrEqual(column.x + column.width + 1)
    })
  }

  for (const [name, answer] of [
    ['a code block', 'Run this:\n\n```sh\nls\n```'],
    ['a table', 'The figures:\n\n| a | b |\n|---|---|\n| 1 | 2 |'],
  ] as const) {
    test(`does not show when the answer ends with ${name}`, async ({ page }) => {
      await seedApp(page, '/', PORT, { answer })
      await expect(page.getByTestId('msg-assistant').last().locator('.markdown')).toBeVisible()
      await settle(page)
      await expect(page.locator('.clea-paraph')).toHaveCount(0)
    })
  }

  test('fills its 17px box: the rules of Markdown images do not reach it', async ({ page }) => {
    await seedApp(page, '/', PORT, { answer: ANSWER })
    const mark = page.locator('.clea-paraph').last()
    await expect(mark).toBeVisible()
    const box = (await mark.boundingBox())!
    const img = (await mark.locator('img, svg').first().boundingBox())!
    for (const k of ['x', 'y', 'width', 'height'] as const) expect(img[k], k).toBeCloseTo(box[k], 0)
    expect(box.height).toBeCloseTo(17, 0)
  })

  test('watches only the answers on screen', async ({ page }) => {
    // Every ResizeObserver target still observed; those out of the document
    // are answers nobody will see again.
    await page.addInitScript(() => {
      const live = new Map<ResizeObserver, Set<Element>>()
      window.ResizeObserver = class extends ResizeObserver {
        observe(el: Element, o?: ResizeObserverOptions) {
          live.set(this, (live.get(this) ?? new Set()).add(el))
          super.observe(el, o)
        }
        unobserve(el: Element) { live.get(this)?.delete(el); super.unobserve(el) }
        disconnect() { live.delete(this); super.disconnect() }
      }
      ;(window as unknown as { __gone: () => number }).__gone = () =>
        [...live.values()].flatMap((s) => [...s]).filter((el) => !el.isConnected).length
    })
    await seedApp(page, '/', PORT, { answer: ANSWER })
    const gone = () => page.evaluate(() => (window as unknown as { __gone: () => number }).__gone())
    const TEXTS: Record<string, string> = { c1: 'The last paragraph.', c2: 'Demo answer.' }
    const visit = async (id: string) => {
      await page.getByTestId(`conv-${id}`).click()
      await expect(page.locator('.markdown > p', { hasText: TEXTS[id] }).locator('.clea-paraph')).toBeVisible()
      await settle(page)
    }
    for (const id of ['c2', 'c1']) await visit(id)
    const before = await gone()
    for (const id of ['c2', 'c1', 'c2', 'c1', 'c2', 'c1']) await visit(id)
    expect(await gone(), 'paragraphs observed after they left').toBeLessThanOrEqual(before)
  })
})
