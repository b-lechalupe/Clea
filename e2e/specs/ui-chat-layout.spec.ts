// Chat screen against e2e/mockups/chat.html, unit by unit.
// Each describe block is one unit:
// run one with `npm run test:e2e -- ui-chat-layout`.
//
// The app is seeded (e2e/helpers/seed.ts) with the mockup's projects and
// conversations; c1 ("Prepare the Tuesday meeting") carries the answer
// under test (e2e/helpers/chat-content.ts).
import { readFileSync } from 'node:fs'
import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub, reloadSettled } from '../helpers/stub'
import { seedApp } from '../helpers/seed'
import { workerPort } from '../helpers/ports'
import { QUESTION, READER, RICH, PREV } from '../helpers/chat-content'
import { openMockup, styleDiff, blurBoth, BOX, TEXT, DEFAULT, SIZE } from '../helpers/style-compare'

const PORT = workerPort(8781)
const DESKTOP = { width: 1280, height: 844 }
const MOBILE = { width: 390, height: 844 }
let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

/** Open c1 with `answer` as its assistant message; returns the rendered Markdown. */
async function openAnswer(page: Page, answer: string, size = DESKTOP) {
  await page.setViewportSize(size)
  await seedApp(page, '/', PORT, { question: QUESTION, answer })
  // first(): c1's seeded answer. A test that sends a new message must
  // keep pointing at it (last() would move to the new answer).
  const md = page.getByTestId('msg-assistant').first().locator('.markdown').first()
  await expect(md).toBeVisible()
  return md
}
const css = (l: ReturnType<Page['locator']>, p: string) => l.evaluate((e, p) => getComputedStyle(e).getPropertyValue(p), p)
/** A token as the browser computes it, to compare with a computed value. */
const token = (page: Page, name: string, prop = 'color') => page.evaluate(([name, prop]) => {
  const e = document.createElement('div')
  e.style.setProperty(prop, `var(${name})`)
  document.body.append(e)
  const v = getComputedStyle(e).getPropertyValue(prop)
  e.remove()
  return v
}, [name, prop] as const)

// The Markdown reader, static: chat.html "MARKDOWN READER"
// (CSS) and renderMd() (behavior). Formulas with Temml, closed code
// blocks colored with highlight.js, tables in a scrolling region, task
// boxes. The sanitizer allowlist never widens.
test.describe('C1 Markdown reader', () => {
  test('formulas: inline and block are MathML; prices stay text', async ({ page }) => {
    const md = await openAnswer(page, READER)
    await expect(md.locator('.mth:not(.block) math').first()).toBeVisible()
    await expect(md.locator('.mth.block math')).toHaveCount(1)
    // "Price: $5 and $10" is money, not a formula.
    const price = md.locator('p', { hasText: 'Price' })
    await expect(price).toHaveText('Price: $5 and $10 in total.')
    await expect(price.locator('.mth')).toHaveCount(0)
  })

  test('an unreadable formula shows its source, marked as such', async ({ page }) => {
    const md = await openAnswer(page, READER)
    const bad = md.locator('.mth.bad')
    await expect(bad).toHaveCount(1)
    await expect(bad).toHaveText('\\frac{a}')
    await expect(bad).toHaveAttribute('title', 'Unreadable formula')
    expect(await css(bad, 'color')).toBe(await token(page, '--danger'))
  })

  test('formulas use the bundled STIX Two Math font', async ({ page }) => {
    const md = await openAnswer(page, READER)
    await expect(md.locator('.mth math').first()).toBeVisible()
    expect(await css(md.locator('.mth math').first(), 'font-family')).toContain('STIX Two Math')
    // Bundled, not a system font: the app declares the face itself and loads it.
    const loaded = await page.evaluate(async () => {
      await document.fonts.load('16px "STIX Two Math"')
      return [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'STIX Two Math' && f.status === 'loaded')
    })
    expect(loaded, 'an @font-face "STIX Two Math" is declared and loaded').toBe(true)
  })

  test('a closed code block is colored, labeled, and keeps one copy button', async ({ page }) => {
    const md = await openAnswer(page, READER)
    const py = md.locator('.codeblock').first()
    await expect(py.locator('.cb-head > span').first()).toHaveText('python')
    const kw = py.locator('code .hljs-keyword').first()
    await expect(kw).toHaveText('def')
    expect(await css(kw, 'color'), 'kit 04 palette: keyword in identity #3F5B3A').toBe('rgb(63, 91, 58)')
    await expect(py.getByTestId('copy-code')).toHaveCount(1)
    await expect(py.getByTestId('copy-code')).toHaveAttribute('aria-label', 'Copy code')
    // A block without a language says "text".
    await expect(md.locator('.codeblock').nth(1).locator('.cb-head > span').first()).toHaveText('text')
  })

  test('copying a code block says so in a toast', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const md = await openAnswer(page, READER)
    await md.locator('.codeblock').first().getByTestId('copy-code').click()
    await expect(page.getByTestId('toast')).toHaveText('Code copied')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('def annuity(capital, months):\n    return capital / months')
  })

  test('a table sits in its own scrolling region', async ({ page }) => {
    const md = await openAnswer(page, READER)
    const region = md.locator('.tw')
    await expect(region).toHaveCount(1)
    await expect(region).toHaveAttribute('role', 'region')
    await expect(region).toHaveAttribute('aria-label', 'Table')
    await expect(region).toHaveAttribute('tabindex', '0')
    await expect(region.locator('> table')).toHaveCount(1)
    expect(await css(region, 'overflow-x')).toBe('auto')
  })

  test('task lists are boxes that say done / to do', async ({ page }) => {
    const md = await openAnswer(page, READER)
    await expect(md.locator('.tbox.on[role="img"][aria-label="Done"]')).toHaveCount(1)
    await expect(md.locator('.tbox:not(.on)[role="img"][aria-label="To do"]')).toHaveCount(1)
    expect(await css(md.locator('li', { has: page.locator('.tbox') }).first(), 'list-style-type')).toBe('none')
    expect(await css(md.locator('.tbox.on'), 'background-color')).toBe(await token(page, '--cta', 'background-color'))
  })

  test('type: 17px body, headings in Fraunces, inline code on code-bg', async ({ page }) => {
    const md = await openAnswer(page, READER)
    expect(await css(md, 'font-size')).toBe('17px')
    expect(parseFloat(await css(md, 'line-height'))).toBeCloseTo(17 * 1.5, 1)
    const h2 = md.locator('h2')
    expect(await css(h2, 'font-family')).toMatch(/^"Fraunces Variable"/)
    expect(await css(h2, 'font-weight')).toBe('500')
    expect(await css(h2, 'font-size')).toBe('21px')
    const code = md.locator(':not(pre) > code').first()
    expect(await css(code, 'background-color')).toBe(await token(page, '--clea-code-bg', 'background-color'))
    expect(await css(md.locator('blockquote'), 'border-left-color')).toBe(await token(page, '--clea-identity', 'border-left-color'))
  })

  test('mobile: body text stays 17px', async ({ page }) => {
    const md = await openAnswer(page, READER, MOBILE)
    expect(await css(md, 'font-size')).toBe('17px')
  })

  test('the sanitizer list gets shorter: no button or svg from the text', async ({ page }) => {
    const md = await openAnswer(page, READER)
    await expect(md).toContainText('trap')
    await expect(md.locator('button', { hasText: 'trap' })).toHaveCount(0)
    await expect(md.locator('svg[width="999"]')).toHaveCount(0)
    await expect(md.locator('rect[width="999"]')).toHaveCount(0)
  })
})

// The reader while the answer is being written: chat.html
// partial() and renderMd(…, { open }). The stub streams REPLY_TEXT and
// leaves the stream open (REPLY_HANG=1), so the answer stays "being
// written" with exactly that text.
test.describe('C2 reader while streaming', () => {
  /** Send a question; the answer streams `text` and never finishes. */
  async function streaming(page: Page, base: number, text: string) {
    const port = workerPort(base)
    const s = await startStub(port, { REPLY_TEXT: text, REPLY_HANG: '1' })
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', port, { active: 'root' })
    await page.getByTestId('composer-input').fill(QUESTION)
    await page.getByTestId('composer-input').press('Enter')
    const msg = page.getByTestId('msg-assistant').last()
    await expect(msg).not.toHaveClass(/\bdone\b/) // still being written
    return { s, md: msg.locator('.markdown') }
  }

  test('an open code block shows as a block, not colored, no copy button yet', async ({ page }) => {
    const { s, md } = await streaming(page, 8782, 'Here:\n\n```python\ndef annuity(capital, months):\n    return capital')
    try {
      const block = md.locator('.codeblock')
      await expect(block).toHaveCount(1)
      await expect(block.locator('.cb-head > span').first()).toHaveText('python')
      await expect(block.locator('code')).toContainText('return capital')
      await expect(md).not.toContainText('```')
      await expect(block.locator('[class^="hljs-"]')).toHaveCount(0)
      await expect(block.getByTestId('copy-code')).toHaveCount(0)
    } finally { s.kill() }
  })

  test('a block closed before the end is colored at once, with its copy button', async ({ page }) => {
    const { s, md } = await streaming(page, 8783, '```python\ndef f(x):\n    return x\n```\n\nAnd then, the rest')
    try {
      await expect(md).toContainText('And then')
      const block = md.locator('.codeblock')
      await expect(block.locator('.hljs-keyword').first()).toHaveText('def')
      await expect(block.getByTestId('copy-code')).toHaveCount(1)
    } finally { s.kill() }
  })

  test('half a block formula waits: no $$, no raw source', async ({ page }) => {
    const { s, md } = await streaming(page, 8784, 'The calculation:\n\n$$\na = C \\cdot \\frac{t}{1 - (1')
    try {
      await expect(md).toContainText('The calculation')
      await expect(md).not.toContainText('$$')
      await expect(md).not.toContainText('\\frac')
      await expect(md.locator('.mth')).toHaveCount(0)
    } finally { s.kill() }
  })

  test('half an inline formula waits; money is not a formula', async ({ page }) => {
    const { s, md } = await streaming(page, 8785, 'Price: $5 and $10.\n\nSo $t = \\frac{0.036')
    try {
      await expect(md).toContainText('Price: $5 and $10.')
      await expect(md).toContainText('So')
      await expect(md).not.toContainText('\\frac')
      await expect(md).not.toContainText('$t')
    } finally { s.kill() }
  })

  test('half a \\[ … \\] formula waits too', async ({ page }) => {
    const { s, md } = await streaming(page, 8786, 'Here:\n\n\\[ a = \\frac{1}{2')
    try {
      await expect(md).toContainText('Here')
      await expect(md).not.toContainText('\\[')
      await expect(md).not.toContainText('\\frac')
    } finally { s.kill() }
  })
})

// Remote images: chat.html renderMd() ([data-remote] cards) and
// askImage(). Nothing leaves the device before the user asks; the
// sheet shows the FULL address, because a booby-trapped text can hide
// data in it. A route stands in for the image host and counts what the
// app really fetched.
test.describe('C3 remote images', () => {
  const HOST = 'images.example.test'
  const URL_ = `https://${HOST}/rates.png?u=secret-123`
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const ANSWER = `Here is the public rate card:\n\n![Rate card](${URL_})\n\nEnd.`

  /** Count requests to the image host; answer with a PNG (or 404). */
  async function host(page: Page, status = 200) {
    const hits: { referer?: string }[] = []
    await page.route(`https://${HOST}/**`, (route) => {
      hits.push({ referer: route.request().headers().referer })
      return status === 200
        ? route.fulfill({ status, contentType: 'image/png', body: PNG })
        : route.fulfill({ status, body: 'nope' })
    })
    return hits
  }

  test('a remote image is a card that says it was not loaded; nothing is fetched', async ({ page }) => {
    const hits = await host(page)
    const md = await openAnswer(page, ANSWER)
    const card = md.getByTestId('remote-image')
    await expect(card).toBeVisible()
    await expect(card).toContainText('Rate card')
    await expect(card).toContainText(`Image on ${HOST}, not loaded. Show…`)
    await expect(md.locator('img:not(.clea-paraph img)')).toHaveCount(0)
    await page.waitForTimeout(500) // give a stray load the time to fire
    expect(hits).toHaveLength(0)
  })

  test('the sheet shows the full address; Cancel loads nothing', async ({ page }) => {
    const hits = await host(page)
    const md = await openAnswer(page, ANSWER)
    await md.getByTestId('remote-image').click()
    const dlg = page.locator('.modal')
    await expect(dlg.locator('.modal-title')).toHaveText('Show this image?')
    await expect(dlg).toContainText(`${HOST} will see your IP address and the full address below.`)
    await expect(dlg.locator('.url')).toHaveText(URL_)
    await expect(page.getByTestId('modal-confirm')).toHaveText('Show image')
    await page.getByTestId('modal-cancel').click()
    await expect(dlg).toHaveCount(0)
    await expect(md.getByTestId('remote-image')).toBeVisible()
    await page.waitForTimeout(300)
    expect(hits).toHaveLength(0)
  })

  test('"Show image" loads it once, with no referrer', async ({ page }) => {
    const hits = await host(page)
    const md = await openAnswer(page, ANSWER)
    await md.getByTestId('remote-image').click()
    await page.getByTestId('modal-confirm').click()
    const img = md.locator('img:not(.clea-paraph img)')
    await expect(img).toHaveAttribute('src', URL_)
    await expect(img).toHaveAttribute('alt', 'Rate card')
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(1)
    await expect(md.getByTestId('remote-image')).toHaveCount(0)
    expect(hits).toHaveLength(1)
    expect(hits[0].referer, 'no-referrer: the host does not learn where it was shown').toBeUndefined()
  })

  test('an image that cannot load says so', async ({ page }) => {
    await host(page, 404)
    const md = await openAnswer(page, ANSWER)
    await md.getByTestId('remote-image').click()
    await page.getByTestId('modal-confirm').click()
    await expect(md).toContainText('Image not found or unreachable.')
  })

  test('in a confidential conversation a remote image is blocked, with no button', async ({ page }) => {
    const hits = await host(page)
    const port = workerPort(8787)
    const s = await startStub(port, { REPLY_TEXT: ANSWER })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port, { active: 'root' })
      await page.getByTestId('new-confidential').click()
      await page.getByTestId('composer-input').fill(QUESTION)
      await page.getByTestId('composer-input').press('Enter')
      const md = page.getByTestId('msg-assistant').last().locator('.markdown')
      await expect(md).toContainText('End.')
      await expect(md).toContainText(`Remote image blocked in confidential mode (${HOST}).`)
      await expect(md.getByTestId('remote-image')).toHaveCount(0)
      await expect(md.locator('button:not(.cb-copy)')).toHaveCount(0)
      await page.waitForTimeout(300)
      expect(hits).toHaveLength(0)
    } finally { s.kill() }
  })

  test('only https gets a card; a plain-http image is its alt text', async ({ page }) => {
    const md = await openAnswer(page, 'Before ![Diagram](http://evil.example.test/x.png) after')
    await expect(md).toContainText('Before Diagram after')
    await expect(md.getByTestId('remote-image')).toHaveCount(0)
    await expect(md.locator('img:not(.clea-paraph img)')).toHaveCount(0)
  })

  test('layout: the card is the mockup\'s dashed row, icon 22px, at most 440px wide', async ({ page }) => {
    const md = await openAnswer(page, ANSWER)
    const card = md.getByTestId('remote-image')
    expect(await css(card, 'display')).toBe('flex')
    expect(await css(card, 'border-top-style')).toBe('dashed')
    const b = (await card.boundingBox())!
    expect(b.width).toBeLessThanOrEqual(440)
    const icon = (await card.locator('svg').boundingBox())!
    expect(Math.round(icon.width)).toBe(22)
    expect(Math.round(icon.height)).toBe(22)
    // Title above the line, not run together.
    const t = (await card.locator('b').boundingBox())!
    const sub = (await card.locator('small').boundingBox())!
    expect(sub.y).toBeGreaterThanOrEqual(t.y + t.height - 1)
  })

  test('layout: the sheet\'s scrim covers the whole screen, not the message column', async ({ page }) => {
    const md = await openAnswer(page, ANSWER)
    await md.getByTestId('remote-image').click()
    const scrim = (await page.locator('.modal-scrim').boundingBox())!
    expect(scrim.x).toBe(0)
    expect(scrim.y).toBe(0)
    expect(scrim.width).toBe(DESKTOP.width)
    expect(scrim.height).toBe(DESKTOP.height)
  })

  test('an embedded image shows at once, with its caption', async ({ page }) => {
    const data = `data:image/png;base64,${PNG.toString('base64')}`
    const md = await openAnswer(page, `![Dot](${data} "A single pixel")`)
    await expect(md.locator('img:not(.clea-paraph img)')).toHaveAttribute('alt', 'Dot')
    await expect(md.locator('.imgcap')).toHaveText('A single pixel')
  })
})

/** Render `text` with the mockup's own reader (renderMd) inside its thread. */
async function mockReader(context: Parameters<typeof openMockup>[0], text: string, opt: Record<string, boolean> = {}, size = DESKTOP) {
  const mockPage = await openMockup(context, 'chat.html', size)
  await mockPage.evaluate(([text, opt]) => {
    const m = document.createElement('div')
    m.className = 'm a'
    const d = document.createElement('div')
    m.append(d)
    document.querySelector('.ch')!.append(m)
    // @ts-expect-error renderMd is the mockup's global
    renderMd(d, text, opt)
    m.scrollIntoView()
  }, [text, opt] as const)
  return { mockPage, mock: mockPage.locator('.ch > .m.a').last().locator('.markdown') }
}

// Computed styles against the mockup, pair by pair (helpers/style-compare.ts).
// The mockup's default state ("Full conversation") shows RICH as its
// second answer; the app shows it as c1's answer.
test.describe('C1 style vs mockup', () => {
  test('reader: text, code card, table and formula match the mockup', async ({ page, context }) => {
    const app = await openAnswer(page, RICH)
    const mockPage = await openMockup(context, 'chat.html', DESKTOP)
    const mock = mockPage.locator('.m.a').nth(1).locator('.markdown').first()
    const pairs: [string, string, string[]?][] = [
      // position: the app's paraphe needs position:relative on <p>; the
      // mockup has no paraphe, so that one property is not compared.
      ['p', 'p', DEFAULT.filter((p) => p !== 'position')],
      ['p strong', 'p strong'],
      ['.mth.block', '.mth.block'],
      ['.codeblock', '.codeblock'],
      ['.cb-head', '.cb-head'],
      ['.cb-head > span', '.cb-head > span'],
      ['.cb-copy', '.cb-copy', [...DEFAULT, ...SIZE]],
      ['.cb-copy svg', '.cb-copy svg', SIZE],
      ['.codeblock pre', '.codeblock pre'],
      ['.codeblock code', '.codeblock code'],
      ['.tw', '.tw'],
      ['th', 'th'],
      ['td', 'td'],
    ]
    const diffs: string[] = []
    for (const [a, m, props] of pairs) {
      for (const d of await styleDiff(app.locator(a).first(), mock.locator(m).first(), props)) diffs.push(`${a} — ${d}`)
    }
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  })
})

test.describe('C3 style vs mockup', () => {
  test('the remote image card matches the mockup', async ({ page, context }) => {
    const text = 'Here:\n\n![Rate card](https://images.example.test/rates.png)\n\nEnd.'
    const app = await openAnswer(page, text)
    const { mock } = await mockReader(context, text)
    const pairs: [string, string, string[]?][] = [
      ['.rimg', '.rimg'],
      ['[data-testid="remote-image"]', '.rimg button', [...DEFAULT, 'min-height', 'max-width']],
      ['[data-testid="remote-image"] svg', '.rimg button > svg', [...SIZE, 'color']],
      ['[data-testid="remote-image"] b', '.rimg b'],
      ['[data-testid="remote-image"] small', '.rimg small'],
    ]
    const diffs: string[] = []
    for (const [a, m, props] of pairs) {
      for (const d of await styleDiff(app.locator(a).first(), mock.locator(m).first(), props)) diffs.push(`${a} — ${d}`)
    }
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  })
})

// Previews of closed blocks: chat.html kindOf(), preview(),
// addPreview(), htmlDoc(). Nothing is rendered before "Preview"; HTML is
// sanitized, sandboxed with no script and no network. Block order in
// PREV: svg, csv, html, markdown.
test.describe('C4 previews', () => {
  const SVG = 0, CSV = 1, HTML = 2, MD = 3
  const toggle = (block: ReturnType<Page['locator']>, label: 'Code' | 'Preview') => block.locator('.pvt button', { hasText: label })

  test('svg, csv, html and markdown blocks get Code / Preview; nothing rendered before', async ({ page }) => {
    const md = await openAnswer(page, PREV + '\n\n```python\nprint(1)\n```')
    const blocks = md.locator('.codeblock')
    for (const i of [SVG, CSV, HTML, MD]) {
      const g = blocks.nth(i).locator('.pvt')
      await expect(g).toHaveAttribute('role', 'group')
      await expect(g).toHaveAttribute('aria-label', 'Block view')
      await expect(toggle(blocks.nth(i), 'Code')).toHaveAttribute('aria-pressed', 'true')
      await expect(toggle(blocks.nth(i), 'Preview')).toHaveAttribute('aria-pressed', 'false')
    }
    await expect(md.locator('.pv')).toHaveCount(0)
    await expect(md.locator('iframe')).toHaveCount(0)
    await expect(blocks.nth(4).locator('.pvt')).toHaveCount(0) // python: no preview
  })

  test('svg: Preview shows an image of the drawing, Code brings the code back', async ({ page }) => {
    const md = await openAnswer(page, PREV)
    const block = md.locator('.codeblock').nth(SVG)
    await toggle(block, 'Preview').click()
    await expect(toggle(block, 'Preview')).toHaveAttribute('aria-pressed', 'true')
    await expect(block.locator('pre')).toBeHidden()
    const img = block.locator('.pv-svg img')
    await expect(img).toHaveAttribute('alt', 'SVG preview')
    expect(await img.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)
    await expect(block.getByRole('button', { name: 'Full-screen preview' })).toBeVisible()
    await toggle(block, 'Code').click()
    await expect(block.locator('pre')).toBeVisible()
    await expect(block.locator('.pv')).toBeHidden()
    await expect(block.getByRole('button', { name: 'Full-screen preview' })).toBeHidden()
  })

  test('csv: a table, separator guessed, quotes respected', async ({ page }) => {
    const md = await openAnswer(page, PREV)
    const block = md.locator('.codeblock').nth(CSV)
    await toggle(block, 'Preview').click()
    const table = block.locator('.pv-csv table')
    await expect(table.locator('th')).toHaveText(['Item', 'Amount', 'Due'])
    await expect(table.locator('tbody tr')).toHaveCount(3)
    await expect(table.locator('td', { hasText: 'Misc ; contingency' })).toHaveCount(1)
    await expect(block.locator('.pv-csv .tw')).toHaveAttribute('role', 'region')
  })

  test('csv: 200 rows at most, and it says how many there are', async ({ page }) => {
    const rows = Array.from({ length: 250 }, (_, i) => `l${i};${i}`).join('\n')
    const md = await openAnswer(page, '```csv\nName;Value\n' + rows + '\n```')
    const block = md.locator('.codeblock').first()
    await toggle(block, 'Preview').click()
    await expect(block.locator('tbody tr')).toHaveCount(200)
    await expect(block.locator('.pvn')).toHaveText('First 200 rows of 250.')
  })

  test('html: sandboxed, no script, no network, and it says so', async ({ page }) => {
    const hits: string[] = []
    await page.route('https://evil.example.test/**', (r) => { hits.push(r.request().url()); return r.fulfill({ status: 200, body: '' }) })
    const evil = '```html\n<h1>Title</h1>\n<img src="https://evil.example.test/leak.png">\n<script>document.title = "pwned"</script>\n<a href="https://evil.example.test/link">link</a>\n```'
    const md = await openAnswer(page, evil)
    const block = md.locator('.codeblock').first()
    await toggle(block, 'Preview').click()
    const frame = block.locator('.pv-html iframe')
    await expect(frame).toHaveAttribute('sandbox', '')
    await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer')
    await expect(frame).toHaveAttribute('title', 'HTML preview')
    const doc = (await frame.getAttribute('srcdoc')) ?? ''
    expect(doc).toContain('Content-Security-Policy')
    expect(doc).toContain("default-src 'none'")
    expect(doc).not.toContain('<script')
    expect(doc).not.toContain('href=')
    await expect(page.frameLocator('.pv-html iframe').locator('h1')).toHaveText('Title')
    await expect(block.locator('.pvn')).toHaveText('No script, no link, no network.')
    await page.waitForTimeout(500)
    expect(hits).toEqual([])
    expect(await page.title()).not.toBe('pwned')
  })

  test('markdown: rendered by the reader, without nested previews', async ({ page }) => {
    const md = await openAnswer(page, PREV)
    const block = md.locator('.codeblock').nth(MD)
    await toggle(block, 'Preview').click()
    const inner = block.locator('.pv-md .markdown')
    await expect(inner.locator('h2')).toHaveText('To do')
    await expect(inner.locator('.tbox.on')).toHaveCount(1)
    await expect(inner.locator('.mth math')).toHaveCount(1)
    await expect(inner.locator('.pvt')).toHaveCount(0)
  })

  test('full screen: a sheet titled "Preview", closed by its button or Escape', async ({ page }) => {
    const md = await openAnswer(page, PREV)
    const block = md.locator('.codeblock').nth(SVG)
    await toggle(block, 'Preview').click()
    await block.getByRole('button', { name: 'Full-screen preview' }).click()
    const sheet = page.getByRole('dialog')
    await expect(sheet).toBeVisible()
    await expect(sheet.getByRole('heading', { name: 'Preview' })).toBeVisible()
    await expect(sheet.locator('.pv-svg img')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
    await block.getByRole('button', { name: 'Full-screen preview' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })

  for (const [label, size, m] of [['desktop', DESKTOP, 24], ['phone', MOBILE, 0]] as const) {
    test(`layout (${label}): the full-screen sheet fills the screen (mockup .sheet.full)`, async ({ page }) => {
      const md = await openAnswer(page, PREV, size)
      const block = md.locator('.codeblock').nth(SVG)
      await toggle(block, 'Preview').click()
      await block.getByRole('button', { name: 'Full-screen preview' }).click()
      // Desktop: calc(100vw - 48px) capped at 1100px, centered; phone: edge
      // to edge. Polled: under load the first layout can be read too early.
      const box = async () => {
        const b = (await page.getByRole('dialog').boundingBox())!
        return [Math.round(b.width), Math.round(b.height), Math.round(b.x + b.width / 2)]
      }
      await expect.poll(box).toEqual([Math.min(size.width - 2 * m, m ? 1100 : size.width), size.height - 2 * m, size.width / 2])
      // The preview fills the sheet under its header (mockup .sheet.full .pv { flex: 1 }).
      await expect.poll(async () => {
        const sheet = (await page.getByRole('dialog').boundingBox())!
        const pv = (await page.getByRole('dialog').locator('.pv').boundingBox())!
        return Math.round(Math.abs(pv.y + pv.height - (sheet.y + sheet.height)))
      }, { message: 'preview reaches the bottom of the sheet' }).toBe(0)
    })
  }

  test('not while the answer is being written', async ({ page }) => {
    const port = workerPort(8788)
    const s = await startStub(port, { REPLY_TEXT: '```svg\n<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n```\n\nAnd the rest', REPLY_HANG: '1' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port, { active: 'root' })
      await page.getByTestId('composer-input').fill(QUESTION)
      await page.getByTestId('composer-input').press('Enter')
      const md = page.getByTestId('msg-assistant').last().locator('.markdown')
      await expect(md).toContainText('And the rest')
      await expect(md.locator('.codeblock')).toHaveCount(1)
      await expect(md.locator('.pvt')).toHaveCount(0)
    } finally { s.kill() }
  })

  test('an opened preview survives a new message', async ({ page }) => {
    const md = await openAnswer(page, PREV)
    const block = md.locator('.codeblock').nth(SVG)
    await toggle(block, 'Preview').click()
    await expect(block.locator('.pv-svg img')).toBeVisible()
    await page.getByTestId('composer-input').fill('Thanks')
    await page.getByTestId('composer-input').press('Enter')
    await expect(page.getByTestId('msg-assistant')).toHaveCount(2)
    await expect(page.locator('.msg.a.done')).toHaveCount(2)
    await expect(block.locator('.pv-svg img')).toBeVisible()
    await expect(block.locator('pre')).toBeHidden()
    await expect(toggle(block, 'Preview')).toHaveAttribute('aria-pressed', 'true')
  })
})

test.describe('C4 style vs mockup', () => {
  /** Open the app and the mockup on PREV, then the preview of block i on both sides. */
  async function both(page: Page, context: Parameters<typeof openMockup>[0], i: number, size = DESKTOP) {
    const app = await openAnswer(page, PREV, size)
    const { mock } = await mockReader(context, PREV, {}, size)
    const open = async (j: number) => {
      for (const side of [app, mock]) {
        const b = side.locator('.codeblock').nth(j).locator('.pvt button', { hasText: 'Preview' })
        await b.click()
        // Compare only once the preview is on: the toggle AND the card's
        // .pvon state (the border the first compare reads).
        await expect(b).toHaveAttribute('aria-pressed', 'true')
        await expect(side.locator('.codeblock').nth(j)).toHaveClass(/pvon/)
      }
      return { app: app.locator('.codeblock').nth(j), mock: mock.locator('.codeblock').nth(j) }
    }
    return { ...(await open(i)), open }
  }
  async function compare(pairs: [ReturnType<Page['locator']>, ReturnType<Page['locator']>, string, string[]?][]) {
    const diffs: string[] = []
    for (const [a, m, name, props] of pairs) for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  }

  test('desktop: toggle, svg, html and csv previews match the mockup', async ({ page, context }) => {
    const first = await both(page, context, 0)
    let { app, mock } = first
    await compare([
      [app, mock, 'card (preview on)'],
      [app.locator('.pvt'), mock.locator('.pvt'), 'toggle group'],
      [app.locator('.pvt button[aria-pressed="true"]'), mock.locator('.pvt button[aria-pressed="true"]'), 'pressed toggle', [...DEFAULT, 'min-height']],
      [app.locator('.pvt button[aria-pressed="false"]'), mock.locator('.pvt button[aria-pressed="false"]'), 'other toggle', [...DEFAULT, 'min-height']],
      [app.getByRole('button', { name: 'Full-screen preview' }), mock.locator('[aria-label="Full-screen preview"]'), 'full-screen button', [...DEFAULT, ...SIZE]],
      [app.locator('.pv-svg'), mock.locator('.pv-svg'), 'svg preview'],
    ])
    ;({ app, mock } = await first.open(2))
    await compare([
      [app.locator('.pv-html iframe'), mock.locator('.pv-html iframe'), 'html frame', [...BOX, 'height']],
      [app.locator('.pvn'), mock.locator('.pvn'), 'html note'],
    ])
    ;({ app, mock } = await first.open(1))
    await compare([
      [app.locator('.pv-csv'), mock.locator('.pv-csv'), 'csv preview', [...BOX, 'max-height']],
      [app.locator('.pv-csv th'), mock.locator('.pv-csv th'), 'csv header'],
      [app.locator('.pv-csv td'), mock.locator('.pv-csv td'), 'csv cell'],
    ])
  })

  test('phone: the toggles are 44px tall', async ({ page, context }) => {
    const { app, mock } = await both(page, context, 0, MOBILE)
    // Pointer away from both pages: a hovered toggle turns white.
    await page.mouse.move(0, 0)
    await mock.page().mouse.move(0, 0)
    await compare([
      [app.locator('.pvt button[aria-pressed="false"]'), mock.locator('.pvt button[aria-pressed="false"]'), 'toggle', [...DEFAULT, 'min-height']],
    ])
  })
})

// Message actions: chat.html msgEl() / paint() and the CSS lines
// .ma, .star, .bub, .bub.long, @media (hover: hover). The star moves from
// the avatar column to the actions of the LAST answer; copy on every
// answer; "…" menus; long pasted messages folded.
test.describe('C5 message actions', () => {
  const ANSWER = 'Here is **bold** and `code`.'
  /** c1 with ANSWER, then a second exchange, so the first answer is not the last. */
  async function twoAnswers(page: Page) {
    await openAnswer(page, ANSWER)
    await page.getByTestId('composer-input').fill('Again')
    await page.getByTestId('composer-input').press('Enter')
    await expect(page.locator('.msg.a.done, .m.a.done')).toHaveCount(2)
    return { first: page.getByTestId('msg-assistant').first(), last: page.getByTestId('msg-assistant').last() }
  }
  const actions = (msg: ReturnType<Page['locator']>) => msg.locator('.ma')

  test('no avatar column: the action row is commands only (kit 04: the paraphe concludes)', async ({ page }) => {
    const { first, last } = await twoAnswers(page)
    await expect(page.locator('.a-logo')).toHaveCount(0)
    await expect(actions(last).locator('.star')).toHaveCount(0)
    await expect(actions(first).locator('.star')).toHaveCount(0)
    // The finished answers carry the paraphe on their paragraphs.
    await expect(last.locator('.clea-paraph')).not.toHaveCount(0)
    // The answer text starts at the thread's left edge, like the user's column.
    const md = (await last.locator('.markdown').first().boundingBox())!
    const act = (await actions(last).boundingBox())!
    expect(Math.abs(md.x - act.x - 10), 'actions hang 10px left of the text (mockup margin -10px)').toBeLessThanOrEqual(1)
  })

  // Sync V2 (chat-branches.html): Regenerate on EVERY answer — a new version is
  // a sibling, the old one and what follows stay on their branch.
  test('every answer has Copy, Regenerate and "…"', async ({ page }) => {
    const { first, last } = await twoAnswers(page)
    for (const m of [first, last]) {
      await expect(m.getByTestId('copy-message')).toHaveAttribute('aria-label', 'Copy answer')
      await expect(m.getByTestId('answer-more')).toHaveAttribute('aria-label', 'More actions')
      await expect(m.getByTestId('answer-more')).toHaveAttribute('aria-haspopup', 'menu')
    }
    await expect(last.getByTestId('regenerate')).toHaveAttribute('aria-label', 'Regenerate')
    await expect(first.getByTestId('regenerate')).toHaveAttribute('aria-label', 'Regenerate')
    // Icon buttons: no visible label ("Copy code" was the code-block key).
    await expect(last.getByTestId('copy-message')).not.toContainText('Copy')
  })

  test('copy says "Copied"; the "…" menu copies Markdown or plain text', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const md = await openAnswer(page, ANSWER)
    const msg = page.getByTestId('msg-assistant').first()
    await msg.getByTestId('copy-message').click()
    await expect(page.getByTestId('toast').last()).toHaveText('Copied')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ANSWER)
    await msg.getByTestId('answer-more').click()
    const menu = page.getByRole('menu')
    await expect(menu).toContainText('stub-chat-model, ') // model, HH:MM
    await expect(menu.getByRole('menuitem')).toHaveText(['Copy as Markdown', 'Copy as plain text', 'Regenerate'])
    await menu.getByRole('menuitem', { name: 'Copy as plain text' }).click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await md.innerText())
    expect(await page.evaluate(() => navigator.clipboard.readText())).not.toContain('**')
  })

  test('the "…" of an older answer offers Regenerate too (chat-branches)', async ({ page }) => {
    const { first } = await twoAnswers(page)
    await first.hover()
    await first.getByTestId('answer-more').click()
    await expect(page.getByRole('menu').getByRole('menuitem')).toHaveText(['Copy as Markdown', 'Copy as plain text', 'Regenerate'])
  })

  // Sync V2 (chat-branches.html): the row's CHILDREN hide, not the row — the
  // branch navigator, when there is one, stays visible.
  test('desktop: actions of older answers and of user messages show on hover; the last answer\'s always', async ({ page }) => {
    const { first, last } = await twoAnswers(page)
    await page.mouse.move(0, 0)
    await expect(last.getByTestId('copy-message')).toHaveCSS('opacity', '1')
    await expect(first.getByTestId('copy-message')).toHaveCSS('opacity', '0')
    const user = page.getByTestId('msg-user').first()
    await expect(user.getByTestId('copy-user')).toHaveCSS('opacity', '0')
    await first.hover()
    await expect(first.getByTestId('copy-message')).toHaveCSS('opacity', '1')
    await user.hover()
    await expect(user.getByTestId('copy-user')).toHaveCSS('opacity', '1')
  })

  test('desktop: the user message has Copy and Edit; Edit is disabled while an answer is written', async ({ page }) => {
    // One seed only (the first-run gate shows once per browser context).
    const port = workerPort(8780)
    const s = await startStub(port, { REPLY_TEXT: 'An answer…', REPLY_HANG: '1' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port, { question: QUESTION, answer: ANSWER })
      const user = page.getByTestId('msg-user').first()
      await expect(user.getByTestId('copy-user')).toHaveAttribute('aria-label', 'Copy')
      await expect(user.getByTestId('edit-message')).toHaveAttribute('aria-label', 'Edit')
      await expect(user.getByTestId('user-more')).toHaveCount(0)
      await page.getByTestId('composer-input').fill('Again')
      await page.getByTestId('composer-input').press('Enter')
      await expect(page.getByTestId('msg-assistant').last()).toContainText('An answer')
      await expect(page.getByTestId('msg-user').first().getByTestId('edit-message')).toBeDisabled()
      await expect(page.getByTestId('msg-assistant').last().locator('.ma')).toHaveCount(0)
    } finally { s.kill() }
  })

  test('a long pasted message is folded, "Show all" / "Show less"', async ({ page }) => {
    const long = Array.from({ length: 24 }, (_, i) => `Line ${i + 1}: excerpt of the specifications to reread.`).join('\n')
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT, { question: long, answer: ANSWER })
    const user = page.getByTestId('msg-user').first()
    const fold = user.getByRole('button', { name: 'Show all' })
    await expect(fold).toBeVisible()
    const h1 = (await user.boundingBox())!.height
    await fold.click()
    await expect(user.getByRole('button', { name: 'Show less' })).toBeVisible()
    expect((await user.boundingBox())!.height).toBeGreaterThan(h1 + 100)
    // A short message is never folded.
    await expect(page.getByRole('button', { name: 'Show all' })).toHaveCount(0)
  })

  test.describe('touch screen', () => {
    test.use({ viewport: MOBILE, isMobile: true, hasTouch: true })
    test('phone: actions always visible; the user message has one "…" with Copy / Edit', async ({ page }) => {
      await page.setViewportSize(MOBILE)
      await seedApp(page, '/', PORT, { question: QUESTION, answer: ANSWER })
      const user = page.getByTestId('msg-user').first()
      await expect(actions(user)).toHaveCSS('opacity', '1')
      await expect(user.getByTestId('edit-message')).toHaveCount(0)
      const more = user.getByTestId('user-more')
      await expect(more).toHaveAttribute('aria-label', 'Message actions')
      await more.click()
      await expect(page.getByRole('menu').getByRole('menuitem')).toHaveText(['Copy', 'Edit'])
    })
  })
})

test.describe('C5 style vs mockup', () => {
  async function pairs(page: Page, context: Parameters<typeof openMockup>[0], size: typeof DESKTOP) {
    await openAnswer(page, RICH, size)
    const mock = await openMockup(context, 'chat.html', size)
    await blurBoth(page, mock)
    return { app: page, mock }
  }
  async function compare(list: [ReturnType<Page['locator']>, ReturnType<Page['locator']>, string, string[]?][]) {
    const diffs: string[] = []
    for (const [a, m, name, props] of list) for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  }

  test('desktop: actions, star, icon buttons and the user bubble', async ({ page, context }) => {
    const { app, mock } = await pairs(page, context, DESKTOP)
    const last = app.getByTestId('msg-assistant').last()
    const mlast = mock.locator('.m.a.last')
    await compare([
      [last.locator('.ma'), mlast.locator('.ma'), 'answer actions', [...BOX, 'min-height', 'color']],
      [last.getByTestId('copy-message'), mlast.locator('[data-copy]'), 'copy button', [...BOX, ...SIZE, 'color']],
      [last.getByTestId('copy-message').locator('svg'), mlast.locator('[data-copy] svg'), 'copy icon', SIZE],
      [last.getByTestId('regenerate'), mlast.locator('[data-again]'), 'regenerate button', [...BOX, ...SIZE]],
      [last.getByTestId('answer-more'), mlast.locator('[data-more]'), '"…" button', [...BOX, ...SIZE]],
      [app.locator('.msg.u .bubble, .m.u .bub').first(), mock.locator('.m.u .bub'), 'user bubble'],
    ])
  })

  test('phone: 44px action buttons', async ({ page, context }) => {
    const { app, mock } = await pairs(page, context, MOBILE)
    const last = app.getByTestId('msg-assistant').last()
    const mlast = mock.locator('.m.a.last')
    await compare([
      [last.locator('.ma'), mlast.locator('.ma'), 'answer actions', BOX],
      [last.getByTestId('copy-message'), mlast.locator('[data-copy]'), 'copy button', [...BOX, ...SIZE]],
      [app.locator('.msg.u .bubble, .m.u .bub').first(), mock.locator('.m.u .bub'), 'user bubble'],
    ])
  })
})

// Editing a message: chat.html editEl() / startEdit() and the
// CSS lines .ed, .ed textarea, .ed .f (p, .btn), 720px rules. The box says
// beforehand what will be deleted; Escape cancels; Enter re-sends on
// desktop and inserts a line on a phone (Shift+Enter always a line).
test.describe('C6 editing', () => {
  const ANSWER = 'A first answer.'
  async function startEditing(page: Page, size = DESKTOP, which: 'first' | 'last' = 'first') {
    await openAnswer(page, ANSWER, size)
    const user = page.getByTestId('msg-user')[which]()
    if (size === DESKTOP) {
      await user.hover()
      await user.getByTestId('edit-message').click()
    } else {
      await user.getByTestId('user-more').click()
      await page.getByRole('menu').getByRole('menuitem', { name: 'Edit' }).click()
    }
    return page.getByTestId('edit-box')
  }

  test('the box: text, focus at the end, Cancel / Resend', async ({ page }) => {
    const box = await startEditing(page)
    await expect(box).toHaveValue(QUESTION)
    await expect(box).toHaveAttribute('aria-label', 'Edit the message')
    await expect(box).toBeFocused()
    expect(await box.evaluate((t: HTMLTextAreaElement) => [t.selectionStart, t.selectionEnd])).toEqual([QUESTION.length, QUESTION.length])
    const form = page.locator('form.ed')
    await expect(form.getByRole('button', { name: 'Cancel' })).toBeVisible()
    await expect(page.getByTestId('edit-save')).toHaveText('Resend')
  })

  // Sync V2 (chat-branches.html startEdit): nothing is deleted any more — the
  // note says so whenever something follows.
  test('it says beforehand that nothing is deleted', async ({ page }) => {
    const KEPT = 'Nothing is deleted: the old version and what follows stay reachable with ‹ ›.'
    // One answer after the first question.
    let box = await startEditing(page)
    const id = await box.getAttribute('aria-describedby')
    await expect(page.locator(`#${id}`)).toHaveText(KEPT)
    await page.keyboard.press('Escape')
    // Two exchanges: editing the first question drops 3 messages.
    await page.getByTestId('composer-input').fill('Again')
    await page.getByTestId('composer-input').press('Enter')
    await expect(page.locator('.msg.a.done')).toHaveCount(2)
    const user = page.getByTestId('msg-user').first()
    await user.hover()
    await user.getByTestId('edit-message').click()
    box = page.getByTestId('edit-box')
    await expect(page.locator(`#${await box.getAttribute('aria-describedby')}`)).toHaveText(KEPT)
  })

  test('Escape cancels: the message is unchanged', async ({ page }) => {
    const box = await startEditing(page)
    await box.fill('Something else')
    await box.press('Escape')
    await expect(page.locator('form.ed')).toHaveCount(0)
    await expect(page.getByTestId('msg-user').first()).toContainText(QUESTION)
    await expect(page.getByTestId('msg-assistant')).toContainText(ANSWER)
  })

  test('desktop: Shift+Enter makes a line, Enter re-sends and drops what followed', async ({ page }) => {
    const box = await startEditing(page)
    await box.fill('Modified question')
    await box.press('Shift+Enter')
    await expect(box).toHaveValue('Modified question\n')
    await box.press('Enter')
    await expect(page.locator('form.ed')).toHaveCount(0)
    await expect(page.getByTestId('msg-user')).toHaveCount(1)
    await expect(page.getByTestId('msg-user').first()).toContainText('Modified question')
    await expect(page.getByTestId('msg-assistant').last()).not.toContainText(ANSWER)
    await expect(page.locator('.msg.a.done')).toHaveCount(1)
  })

  test('an empty text does not re-send', async ({ page }) => {
    const box = await startEditing(page)
    await box.fill('   ')
    await page.getByTestId('edit-save').click()
    await expect(page.locator('form.ed')).toHaveCount(1)
    await expect(page.getByTestId('msg-assistant')).toContainText(ANSWER)
  })

  test.describe('touch screen', () => {
    // The rule follows the device (a touch screen), not the width.
    test.use({ isMobile: true, hasTouch: true })
  test('phone: Enter makes a line in the box and in the composer; Resend sends', async ({ page }) => {
    const box = await startEditing(page, MOBILE)
    await box.fill('On the phone')
    await box.press('Enter')
    await expect(box).toHaveValue('On the phone\n')
    await expect(page.locator('form.ed')).toHaveCount(1)
    await page.getByTestId('edit-save').click()
    await expect(page.locator('form.ed')).toHaveCount(0)
    await expect(page.getByTestId('msg-user').first()).toContainText('On the phone')
    // The composer follows the same rule.
    const ta = page.getByTestId('composer-input')
    await ta.fill('line')
    await ta.press('Enter')
    await expect(ta).toHaveValue('line\n')
  })
  })

  // The Enter rule used the 720px width as a stand-in for "a
  // phone with a virtual keyboard": a desktop window split narrow lost
  // Enter-to-send, and a wide tablet with an on-screen keyboard sent on
  // Enter. It now follows the pointer: coarse (touch) → a line; fine → send.
  test('A narrow desktop window still sends on Enter', async ({ page }) => {
    const NARROW = { width: 600, height: 844 }
    await openAnswer(page, ANSWER, NARROW)
    const ta = page.getByTestId('composer-input')
    await ta.fill('Sent from a narrow window')
    await ta.press('Enter')
    await expect(page.getByTestId('msg-user').last()).toContainText('Sent from a narrow window')
    await expect(ta).toHaveValue('')
  })

  test.describe('wide touch screen', () => {
    test.use({ isMobile: true, hasTouch: true })
    test('A wide tablet makes a line on Enter, sends nothing', async ({ page }) => {
      const TABLET = { width: 1024, height: 1366 }
      await openAnswer(page, ANSWER, TABLET)
      const ta = page.getByTestId('composer-input')
      const before = await page.getByTestId('msg-user').count()
      await ta.fill('line')
      await ta.press('Enter')
      await expect(ta).toHaveValue('line\n')
      await expect(page.getByTestId('msg-user')).toHaveCount(before)
    })
  })
})

test.describe('C6 style vs mockup', () => {
  async function editing(page: Page, context: Parameters<typeof openMockup>[0], size: typeof DESKTOP) {
    await openAnswer(page, RICH, size)
    const mock = await openMockup(context, 'chat.html', size)
    // Mockup: the default state's first user message, through its own
    // buttons (hover on desktop, "…" on a phone).
    const mu = mock.locator('.m.u').first()
    const au = page.getByTestId('msg-user').first()
    if (size === DESKTOP) {
      await mu.hover(); await mu.locator('[data-edit]').click()
      await au.hover(); await au.getByTestId('edit-message').click()
    } else {
      await mu.locator('[data-more]').click(); await mock.locator('.mi', { hasText: 'Edit' }).click()
      await au.getByTestId('user-more').click(); await page.getByRole('menu').getByRole('menuitem', { name: 'Edit' }).click()
    }
    await expect(page.locator('form.ed')).toBeVisible()
    await expect(mock.locator('form.ed')).toBeVisible()
    await blurBoth(page, mock)
    return { app: page.locator('form.ed'), mock: mock.locator('form.ed') }
  }
  async function compare(list: [ReturnType<Page['locator']>, ReturnType<Page['locator']>, string, string[]?][]) {
    const diffs: string[] = []
    for (const [a, m, name, props] of list) for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  }

  test('desktop: the edit box matches the mockup', async ({ page, context }) => {
    const { app, mock } = await editing(page, context, DESKTOP)
    await compare([
      [app, mock, 'edit box'],
      [app.locator('textarea'), mock.locator('textarea'), 'field', [...DEFAULT, 'min-height']],
      [app.locator('.f'), mock.locator('.f'), 'footer'],
      [app.locator('.f p'), mock.locator('.f p'), 'warning'],
      [app.locator('.f .btn').first(), mock.locator('.f .btn').first(), 'Cancel', [...DEFAULT, 'min-height']],
      [app.getByTestId('edit-save'), mock.locator('.f .btn.cta'), 'Resend', [...DEFAULT, 'min-height']],
    ])
  })

  test('phone: full-width 44px buttons', async ({ page, context }) => {
    const { app, mock } = await editing(page, context, MOBILE)
    await compare([
      [app.locator('textarea'), mock.locator('textarea'), 'field', TEXT],
      [app.locator('.f p'), mock.locator('.f p'), 'warning'],
      [app.locator('.f .btn').first(), mock.locator('.f .btn').first(), 'Cancel', [...DEFAULT, 'min-height', 'flex-grow']],
    ])
  })
})

// The reasoning line: chat.html line() / thinkLine() and the CSS
// .ln, .lnb, .lnd, .lnd.tk, .dots3. One foldable line, live with dots and
// seconds, then "Thought for {s} s"; the node is KEPT while text arrives,
// so an opened line and the focus survive.
test.describe('C7a reasoning line', () => {
  async function thinking(page: Page, base: number, delay = '200') {
    const port = workerPort(base)
    const s = await startStub(port, { REASONING: '1', STREAM_DELAY_MS: delay })
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', port, { active: 'root' })
    await page.getByTestId('composer-input').fill('Think')
    await page.getByTestId('composer-input').press('Enter')
    return s
  }

  test('live: "Thinking… {s} s" with the three dots, folded', async ({ page }) => {
    const s = await thinking(page, 8763)
    try {
      const live = page.getByTestId('thinking-indicator')
      await expect(live).toHaveText(/^Thinking… \d+ s$/)
      await expect(live.locator('.dots3')).toHaveCount(1)
      await expect(live).toHaveAttribute('aria-expanded', 'false')
      await expect(live).toHaveClass(/\blnb\b/)
    } finally { s.kill() }
  })

  test('done: "Thought for {s} s" with the bulb; opens the text', async ({ page }) => {
    const s = await thinking(page, 8762, '50')
    try {
      const line = page.getByTestId('reasoning-toggle')
      await expect(line).toHaveText(/^Thought for \d+ s$/, { timeout: 15_000 })
      await expect(line.locator('.dots3')).toHaveCount(0)
      await expect(line).not.toContainText('▸')
      await line.click()
      const text = page.getByTestId('reasoning-text')
      await expect(text).toBeVisible()
      await expect(text).toHaveClass(/\blnd\b/)
      await expect(text).toHaveClass(/\btk\b/)
      expect(await text.evaluate((e) => getComputedStyle(e).whiteSpace)).toBe('pre-wrap')
      await line.click()
      await expect(text).toBeHidden()
    } finally { s.kill() }
  })

  test('an opened line keeps its node, its state and the focus while thinking goes on', async ({ page }) => {
    const s = await thinking(page, 8761, '300')
    try {
      const live = page.getByTestId('thinking-indicator')
      await live.click()
      await live.focus()
      await live.evaluate((e) => { (e as HTMLElement & { mark?: number }).mark = 1 })
      const text = page.getByTestId('reasoning-text')
      const len0 = (await text.textContent())?.length ?? 0
      await expect.poll(async () => (await text.textContent())?.length ?? 0).toBeGreaterThan(len0)
      expect(await page.evaluate(() => (document.activeElement as HTMLElement & { mark?: number })?.mark)).toBe(1)
      await expect(page.locator('[aria-expanded="true"]').first()).toBeVisible()
      await expect(text).toBeVisible()
    } finally { s.kill() }
  })

  test('a stored answer shows its reasoning line, folded', async ({ page }) => {
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT, { question: QUESTION, answer: RICH, reasoning: 'I need the constant-annuity formula.' })
    const line = page.getByTestId('reasoning-toggle')
    await expect(line).toHaveAttribute('aria-expanded', 'false')
    await expect(line).toContainText('Thinking')
    await line.click()
    await expect(page.getByTestId('reasoning-text')).toHaveText('I need the constant-annuity formula.')
  })
})

test.describe('C7a style vs mockup', () => {
  test('the reasoning line and its open text match the mockup', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT, { question: QUESTION, answer: RICH, reasoning: 'I need the constant-annuity formula.\n\nThen I compare three terms.' })
    const mock = await openMockup(context, 'chat.html', DESKTOP)
    // Mockup default state: the last answer starts with "Thought for 12 s".
    const mline = mock.locator('.m.a.last .ln').first()
    const aline = page.getByTestId('reasoning-toggle')
    await blurBoth(page, mock)
    const diffs: string[] = []
    const cmp = async (a: ReturnType<Page['locator']>, m: ReturnType<Page['locator']>, name: string, props?: string[]) => {
      for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
    }
    await cmp(aline, mline.locator('.lnb'), 'line button', [...DEFAULT, 'min-height'])
    await cmp(aline.locator('svg').first(), mline.locator('.lnb svg').first(), 'bulb icon', [...SIZE, 'color'])
    await cmp(aline.locator('.cv'), mline.locator('.lnb .cv'), 'chevron', SIZE)
    await aline.click()
    await mline.locator('.lnb').click()
    await cmp(page.getByTestId('reasoning-text'), mline.locator('.lnd'), 'open text', [...DEFAULT, 'max-height'])
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  })
})

// Tool lines: chat.html toolLine() and the demo lines (T.search,
// T.upd, T.conv). What was done, in words, never JSON; consecutive wiki
// reads fold into one line; a wiki entry is a link that opens it (the
// entry id rides in toolActivity); old rows without it show the label
// alone. The stub plays TOOL_SEQUENCE, one call per round.
test.describe('C7b tool lines', () => {
  const ENTRY = { id: 'w-rates', namespace: 'meridian', title: 'Rates and conditions', content: 'Cap: €400 per month.' }
  async function withTools(page: Page, base: number, seq: Array<{ name: string; args: Record<string, unknown> }>) {
    const port = workerPort(base)
    const s = await startStub(port, { TOOLS: '1', TOOL_SEQUENCE: JSON.stringify(seq) })
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', port, { wiki: [ENTRY] })
    await page.getByTestId('composer-input').fill('What is the monthly cap?')
    await page.getByTestId('composer-input').press('Enter')
    await expect(page.locator('.msg.a.done')).toHaveCount(2, { timeout: 15_000 })
    return { s, msg: page.getByTestId('msg-assistant').last() }
  }
  const lines = (msg: ReturnType<Page['locator']>) => msg.getByTestId('tool-activity')

  test('wiki reads fold into one line: searches and the entry read, with a link', async ({ page }) => {
    const { s, msg } = await withTools(page, 8764, [
      { name: 'wiki_search', args: { query: 'equipment financing' } },
      { name: 'wiki_search', args: { query: 'monthly cap' } },
      { name: 'wiki_open', args: { id: ENTRY.id } },
    ])
    try {
      await expect(lines(msg)).toHaveCount(1)
      const line = lines(msg).first()
      const btn = line.locator('.lnb')
      await expect(btn).toHaveText('Wiki consulted, 2 searches')
      await expect(btn).toHaveAttribute('aria-expanded', 'false')
      await btn.click()
      await expect(line.locator('.lnd li')).toHaveText(['« equipment financing »', '« monthly cap »', 'Entry read: Rates and conditions'])
      await expect(line).not.toContainText('{')
      await line.getByRole('button', { name: 'Entry read: Rates and conditions' }).click()
      await expect(page.getByTestId('wiki')).toBeVisible()
      await expect(page.getByTestId('wiki-doc')).toContainText('Cap: €400 per month.')
    } finally { s.kill() }
  })

  test('a wiki write is its own line, with "Open the entry and its revisions"', async ({ page }) => {
    const { s, msg } = await withTools(page, 8760, [
      { name: 'wiki_update', args: { id: ENTRY.id, content: 'Cap: €450 per month.' } },
    ])
    try {
      const line = lines(msg).first()
      await expect(line.locator('.lnb')).toHaveText('Entry updated: Rates and conditions')
      await line.locator('.lnb').click()
      await line.getByRole('button', { name: 'Open the entry and its revisions' }).click()
      await expect(page.getByTestId('wiki-doc')).toContainText('Cap: €450 per month.')
    } finally { s.kill() }
  })

  test('past conversations and the project instructions say what was done', async ({ page }) => {
    const { s, msg } = await withTools(page, 8759, [
      { name: 'conv_search', args: { query: 'invoice' } },
      { name: 'project_prompt_update', args: { content: 'Be brief.' } },
    ])
    try {
      await expect(lines(msg)).toHaveCount(2)
      await expect(lines(msg).nth(0).locator('.lnb')).toHaveText('Conversations searched, 1 search')
      // Nothing to unfold: a plain line, no button.
      await expect(lines(msg).nth(1)).toHaveText('Project instructions updated')
      await expect(lines(msg).nth(1).locator('button')).toHaveCount(0)
    } finally { s.kill() }
  })

  test('an old row without details shows its label alone; never "note"', async ({ page }) => {
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT, { question: QUESTION, answer: 'Answer.', toolActivity: [{ label: 'Searching the notes', at: 0 }] })
    const line = page.getByTestId('msg-assistant').first().getByTestId('tool-activity')
    await expect(line).toHaveText('Searching the notes')
    await expect(line.locator('button')).toHaveCount(0)
  })

  test('the tool labels speak of the wiki and entries, not notes (both languages)', async () => {
    // Read the shipped dictionary: every tools.* string, EN and FR.
    const src = readFileSync(`${process.cwd()}/src/lib/i18n.ts`, 'utf8')
    const labels = [...src.matchAll(/'tools\.[\w.]+':\s*'([^']*)'/g)].map((m) => m[1])
    expect(labels.length).toBeGreaterThan(10)
    for (const l of labels) expect(l.toLowerCase(), l).not.toMatch(/\bnotes?\b/)
  })
})

test.describe('C7b style vs mockup', () => {
  test('a tool line and its open list match the mockup', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP)
    const port = workerPort(8758)
    const s = await startStub(port, { TOOLS: '1', TOOL_SEQUENCE: JSON.stringify([
      { name: 'wiki_search', args: { query: 'monthly cap' } },
      { name: 'wiki_open', args: { id: 'w-rates' } },
    ]) })
    try {
      await seedApp(page, '/', port, { wiki: [{ id: 'w-rates', namespace: 'meridian', title: 'Rates and conditions', content: 'x' }] })
      await page.getByTestId('composer-input').fill('What is the monthly cap?')
      await page.getByTestId('composer-input').press('Enter')
      await expect(page.locator('.msg.a.done')).toHaveCount(2, { timeout: 15_000 })
      const mock = await openMockup(context, 'chat.html', DESKTOP)
      // Mockup default state: the last answer's second line is "Wiki consulted, 2 searches".
      const mline = mock.locator('.m.a.last .ln').nth(1)
      const aline = page.getByTestId('msg-assistant').last().getByTestId('tool-activity').first()
      await blurBoth(page, mock)
      const diffs: string[] = []
      const cmp = async (a: ReturnType<Page['locator']>, m: ReturnType<Page['locator']>, name: string, props?: string[]) => {
        for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
      }
      await cmp(aline.locator('.lnb'), mline.locator('.lnb'), 'line button', [...DEFAULT, 'min-height'])
      await cmp(aline.locator('.lnb svg').first(), mline.locator('.lnb svg').first(), 'book icon', [...SIZE, 'color'])
      await aline.locator('.lnb').click()
      await mline.locator('.lnb').click()
      await cmp(aline.locator('.lnd'), mline.locator('.lnd'), 'open list', DEFAULT)
      await cmp(aline.locator('.lnd ul'), mline.locator('.lnd ul'), 'list', BOX)
      await cmp(aline.locator('.lnd .link'), mline.locator('.lnd .link'), 'entry link', [...DEFAULT, 'min-height'])
      expect(diffs, 'computed styles that differ from the mockup').toEqual([])
    } finally { s.kill() }
  })
})

// Waits, stops, errors: chat.html paint() tail (.wt, .stp) and
// errEl() (.errb), states load / stopped / err / err2. One wait text per
// phase (reasoning and tool already have their live lines): before
// the first word, "Chargement de {model}…" with the breathing star.
// Stopped: one line saying what happened + Regenerate / Retry on the
// LAST answer only. Error: what happened (bold), what to do, Retry +
// Settings, "Technical detail" folded with the raw message.
test.describe('C8 waits, stops, errors', () => {
  async function send(page: Page, text = 'What is the monthly cap?') {
    await page.getByTestId('composer-input').fill(text)
    await page.getByTestId('composer-input').press('Enter')
  }

  test('before the first word: "Loading {model}…"; stopped there: "Stopped before the answer." + Retry, on the last answer only', async ({ page }) => {
    const port = workerPort(8757)
    const s = await startStub(port, { WAIT_FIRST: '1' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await send(page)
      const msg = page.getByTestId('msg-assistant').last()
      await expect(msg.getByTestId('msg-wait')).toHaveText('Loading stub-chat-model…')
      await expect(msg.locator('.wt .clea-motion')).toBeVisible()
      await expect(msg.getByTestId('msg-writing')).toHaveCount(0)

      await page.getByTestId('stop-btn').click()
      await expect(msg.getByTestId('msg-wait')).toHaveCount(0)
      const stp = msg.getByTestId('msg-stopped')
      await expect(stp.locator('span').first()).toHaveText('Stopped before the answer.')
      await expect(stp.getByRole('button')).toHaveText('Retry')
      await expect(page.getByTestId('msg-error')).toHaveCount(0)

      // A second stopped turn: only the last answer offers to try again.
      await send(page, 'And over 48 months?')
      await expect(page.getByTestId('msg-assistant').last().getByTestId('msg-wait')).toBeVisible()
      await page.getByTestId('stop-btn').click()
      await expect(page.getByTestId('msg-stopped')).toHaveCount(2)
      await expect(page.getByTestId('msg-stopped').nth(0).getByRole('button')).toHaveCount(0)
      await expect(page.getByTestId('msg-stopped').nth(1).getByRole('button')).toHaveText('Retry')
    } finally { s.kill() }
  })

  test('stopped mid-answer: "Answer stopped." + Regenerate, and the actions stay', async ({ page }) => {
    const port = workerPort(8756)
    const s = await startStub(port, { STREAM_DELAY_MS: '700' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await send(page)
      const msg = page.getByTestId('msg-assistant').last()
      await expect(msg).toContainText('Hello!', { timeout: 10_000 })
      await expect(msg.getByTestId('msg-wait')).toHaveCount(0)
      await page.getByTestId('stop-btn').click()
      const stp = msg.getByTestId('msg-stopped')
      await expect(stp.locator('span').first()).toHaveText('Answer stopped.')
      await expect(stp.getByRole('button')).toHaveText('Regenerate')
      await expect(msg.getByTestId('copy-message')).toBeVisible()
      await expect(page.getByTestId('msg-error')).toHaveCount(0)
    } finally { s.kill() }
  })

  test('server unreachable: what happened, what to do, Retry + Settings, technical detail folded', async ({ page }) => {
    const port = workerPort(8755)
    const s = await startStub(port)
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', port)
    s.kill()
    await send(page)
    const err = page.getByTestId('msg-error')
    await expect(err).toHaveAttribute('role', 'alert', { timeout: 10_000 })
    await expect(err.locator('b')).toHaveText('The server is not responding')
    await expect(err.locator('p').first()).toHaveText('Check that your model server is running, then try again.')
    await expect(err.getByTestId('retry')).toHaveText('Retry')
    await expect(err.getByTestId('error-settings')).toHaveText('Settings')
    const detail = err.getByRole('button', { name: 'Technical detail' })
    await expect(detail).toHaveAttribute('aria-expanded', 'false')
    await expect(err.locator('code')).toBeHidden()
    await detail.click()
    await expect(err.locator('code')).toBeVisible()
    await expect(err.locator('code')).toContainText(`127.0.0.1:${port}`)
  })

  test('the server refused: "The server refused the request"; Retry gets the answer', async ({ page }) => {
    const port = workerPort(8754)
    const s = await startStub(port, { FAIL_FIRST: '1' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await send(page)
      const err = page.getByTestId('msg-error')
      await expect(err.locator('b')).toHaveText('The server refused the request', { timeout: 10_000 })
      await expect(err.locator('p').first()).toHaveText('Try again, or switch models.')
      await expect(err.locator('code')).toContainText('500')
      await err.getByTestId('retry').click()
      await expect(page.getByTestId('msg-error')).toHaveCount(0, { timeout: 10_000 })
      await expect(page.getByTestId('msg-assistant').last()).toContainText('What is the monthly cap?"', { timeout: 10_000 })
    } finally { s.kill() }
  })
})

test.describe('C8 style vs mockup', () => {
  type L = ReturnType<Page['locator']>
  async function collect(fn: (cmp: (a: L, m: L, name: string, props?: string[]) => Promise<void>) => Promise<void>) {
    const diffs: string[] = []
    await fn(async (a, m, name, props) => { for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`) })
    return diffs
  }

  for (const size of [DESKTOP, MOBILE]) {
    const tag = size === DESKTOP ? 'desktop' : 'phone'
    test(`${tag}: the error block matches the mockup (state "err")`, async ({ page, context }) => {
      const port = workerPort(8753)
      const s = await startStub(port)
      await page.setViewportSize(size)
      await seedApp(page, '/', port)
      s.kill()
      await page.getByTestId('composer-input').fill('What is the monthly cap?')
      await page.getByTestId('send-btn').click() // on a phone Enter makes a line
      const err = page.getByTestId('msg-error')
      await expect(err).toBeVisible({ timeout: 10_000 })
      const mock = await openMockup(context, 'chat.html', size)
      await mock.evaluate('states.err(); render()')
      const m = mock.locator('.errb')
      await blurBoth(page, mock)
      const diffs = await collect(async (cmp) => {
        await cmp(err, m, 'block', [...DEFAULT, 'max-width', 'display'])
        await cmp(err.locator('b'), m.locator('b'), 'title', TEXT)
        await cmp(err.locator('p').first(), m.locator('p'), 'hint', DEFAULT)
        await cmp(err.getByTestId('retry'), m.locator('[data-r]'), 'Retry', [...DEFAULT, 'min-height'])
        await cmp(err.getByTestId('error-settings'), m.locator('[data-s]'), 'Settings', [...DEFAULT, 'min-height'])
        await cmp(err.locator('.lnb'), m.locator('.lnb'), 'detail line', [...DEFAULT, 'min-height'])
        await err.locator('.lnb').click()
        await m.locator('.lnb').click()
        await cmp(err.locator('code'), m.locator('code'), 'detail code', TEXT)
      })
      expect(diffs, 'computed styles that differ from the mockup').toEqual([])
    })
  }

  test('the wait and the stopped line match the mockup (states "load" and "stopped")', async ({ page, context }) => {
    const port = workerPort(8752)
    const s = await startStub(port, { WAIT_FIRST: '1' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await page.getByTestId('composer-input').fill('What is the monthly cap?')
      await page.getByTestId('composer-input').press('Enter')
      const msg = page.getByTestId('msg-assistant').last()
      await expect(msg.getByTestId('msg-wait')).toBeVisible()
      const mock = await openMockup(context, 'chat.html', DESKTOP)
      await mock.evaluate('states.load(); render()')
      await expect(mock.locator('.wt')).toBeVisible()
      const waitDiffs = await collect(async (cmp) => {
        await cmp(msg.getByTestId('msg-wait'), mock.locator('.wt'), 'wait', [...DEFAULT, 'min-height', 'display', 'align-items'])
      })
      await page.getByTestId('stop-btn').click()
      await expect(msg.getByTestId('msg-stopped')).toBeVisible()
      await mock.evaluate('states.stopped(); render()')
      await blurBoth(page, mock)
      const stopDiffs = await collect(async (cmp) => {
        await cmp(msg.getByTestId('msg-stopped'), mock.locator('.stp'), 'stopped line', [...DEFAULT, 'display'])
      })
      expect([...waitDiffs, ...stopDiffs], 'computed styles that differ from the mockup').toEqual([])
    } finally { s.kill() }
  })
})

// The composer: chat.html form (#ta, #mdl, #send, #jump), bar()
// and renderChat() (one draft per conversation, kept when switching), the
// model button disabled while an answer is written, no fine print, the
// confidential strip with the composer's 12px side padding on a phone, the
// model menu's filter as the `.find` field, the jump pill as
// the mockup's round button.
test.describe('C9 composer', () => {
  test('one draft per conversation, kept when switching and across the wiki', async ({ page }) => {
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT)
    const box = page.getByTestId('composer-input')
    await box.fill('draft A')
    await page.getByTestId('conv-list').getByText('Quote for the Vasseur bookshop', { exact: false }).click()
    await expect(box).toHaveValue('')
    await box.fill('draft B')
    await page.getByTestId('conv-list').getByText('Prepare the Tuesday meeting').click()
    await expect(box).toHaveValue('draft A')
    await page.getByTestId('open-wiki').click()
    await expect(page.getByTestId('wiki')).toBeVisible()
    await page.getByTestId('wiki-back').click()
    await expect(page.getByTestId('composer-input')).toHaveValue('draft A')
    await page.getByTestId('conv-list').getByText('Quote for the Vasseur bookshop', { exact: false }).click()
    await expect(box).toHaveValue('draft B')
  })

  test('the model button is disabled while an answer is written (guard)', async ({ page }) => {
    const port = workerPort(8751)
    const s = await startStub(port, { REPLY_HANG: '1' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await page.getByTestId('composer-input').fill('What is the monthly cap?')
      await page.getByTestId('composer-input').press('Enter')
      await expect(page.getByTestId('model-trigger')).toBeDisabled()
      await page.getByTestId('stop-btn').click()
      await expect(page.getByTestId('model-trigger')).toBeEnabled()
    } finally { s.kill() }
  })

  test('no fine print under the composer, and its string is gone', async ({ page }) => {
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT)
    await expect(page.locator('.composer-zone')).not.toContainText('mistakes')
    await expect(page.locator('.composer-zone .fine')).toHaveCount(0)
    const src = readFileSync(`${process.cwd()}/src/lib/i18n.ts`, 'utf8')
    expect(src).not.toContain('chat.fineprint')
  })
})

test.describe('C9 style vs mockup', () => {
  type L = ReturnType<Page['locator']>
  async function collect(fn: (cmp: (a: L, m: L, name: string, props?: string[]) => Promise<void>) => Promise<void>) {
    const diffs: string[] = []
    await fn(async (a, m, name, props) => { for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`) })
    return diffs
  }
  const BTN = [...DEFAULT, 'width', 'height']

  for (const size of [DESKTOP, MOBILE]) {
    const tag = size === DESKTOP ? 'desktop' : 'phone'
    test(`${tag}: send (off, on) and stop buttons, model button`, async ({ page, context }) => {
      const port = workerPort(8750)
      const s = await startStub(port, { REPLY_HANG: '1' })
      try {
        await page.setViewportSize(size)
        await seedApp(page, '/', port)
        const mock = await openMockup(context, 'chat.html', size)
        await mock.evaluate('states.full(); render()')
        await blurBoth(page, mock)
        const diffs = await collect(async (cmp) => {
          await cmp(page.getByTestId('send-btn'), mock.locator('#send'), 'send (empty)', BTN)
          await cmp(page.getByTestId('send-btn').locator('svg'), mock.locator('#send svg'), 'send icon', SIZE)
          await cmp(page.getByTestId('model-trigger'), mock.locator('#mdl'), 'model button', [...DEFAULT, 'min-height'])
          await page.getByTestId('composer-input').fill('What is the monthly cap?')
          await mock.locator('#ta').fill('What is the monthly cap?')
          await blurBoth(page, mock)
          // Both buttons fade to their enabled colors: read them settled.
          for (const l of [page.getByTestId('send-btn'), mock.locator('#send')])
            await expect.poll(() => l.evaluate((e) => getComputedStyle(e).color)).toBe('rgb(247, 244, 238)')
          // The background fades with its own transition: wait for both
          // to settle before comparing, like the stop button below.
          for (const l of [page.getByTestId('send-btn'), mock.locator('#send')])
            await expect.poll(() => l.evaluate((e) => e.getAnimations().length)).toBe(0)
          await cmp(page.getByTestId('send-btn'), mock.locator('#send'), 'send (text)', BTN)
          await page.getByTestId('send-btn').click()
          await page.mouse.move(0, 0) // the stop button takes Send's place under the pointer
          // "load" keeps the mockup answer waiting, so its stop button stays.
          await mock.evaluate('states.load(); render()')
          await expect(mock.locator('#send.stop')).toBeVisible()
          await blurBoth(page, mock)
          // The mockup's #send keeps its node and fades from cta to ink:
          // read both stop buttons once their transitions are over.
          for (const l of [page.getByTestId('stop-btn'), mock.locator('#send.stop')])
            await expect.poll(() => l.evaluate((e) => e.getAnimations().length)).toBe(0)
          await cmp(page.getByTestId('stop-btn'), mock.locator('#send.stop'), 'stop', BTN)
          await cmp(page.getByTestId('stop-btn').locator('svg'), mock.locator('#send.stop svg'), 'stop icon', SIZE)
          await cmp(page.getByTestId('model-trigger'), mock.locator('#mdl'), 'model button while writing', [...DEFAULT, 'min-height'])
        })
        expect(diffs, 'computed styles that differ from the mockup').toEqual([])
      } finally { s.kill() }
    })
  }

  test('desktop: the jump pill is the mockup round button, centered above the composer', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT, { question: QUESTION, answer: RICH })
    await page.locator('.chat-scroll').hover()
    await page.mouse.wheel(0, -1500)
    const pill = page.getByTestId('jump-to-bottom')
    await expect(pill).toBeVisible()
    const mock = await openMockup(context, 'chat.html', DESKTOP)
    await mock.evaluate('states.full(); render()')
    await mock.locator('#chat').hover()
    await mock.mouse.wheel(0, -1500)
    await expect(mock.locator('#jump')).toBeVisible()
    await blurBoth(page, mock)
    const diffs = await collect(async (cmp) => {
      await cmp(pill, mock.locator('#jump'), 'pill', [...BOX, 'width', 'height', 'box-shadow'])
      await cmp(pill.locator('svg'), mock.locator('#jump svg'), 'pill icon', [...SIZE, 'transform'])
    })
    // Where it sits: centered on the composer, the same gap above it.
    const place = async (p: Page, pillSel: string, formSel: string) => {
      const a = (await p.locator(pillSel).boundingBox())!, f = (await p.locator(formSel).boundingBox())!
      return { gap: Math.round(f.y - (a.y + a.height)), center: Math.round(a.x + a.width / 2 - (f.x + f.width / 2)) }
    }
    expect(await place(page, '[data-testid="jump-to-bottom"]', '.composer')).toEqual(await place(mock, '#jump', '#form'))
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  })

  test('phone: the confidential strip has the 12px side padding of the composer', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT)
    await page.getByTestId('new-confidential').click()
    await page.setViewportSize(MOBILE)
    const strip = page.getByTestId('confidential-strip')
    await expect(strip).toBeVisible()
    const mock = await openMockup(context, 'chat.html', MOBILE)
    await mock.evaluate('states.conf(); render()')
    const m = mock.locator('.strip:not(.tl)')
    const a = (await strip.boundingBox())!, b = (await m.boundingBox())!
    expect({ x: Math.round(a.x), width: Math.round(a.width) }).toEqual({ x: Math.round(b.x), width: Math.round(b.width) })
    const diffs = await collect(async (cmp) => { await cmp(strip, m, 'strip', DEFAULT) })
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  })

  test('phone: the model filter is the mockup .find field (icon, look)', async ({ page, context }) => {
    const port = workerPort(8749)
    const s = await startStub(port, { MANY_MODELS: '10' })
    try {
      await page.setViewportSize(MOBILE)
      await seedApp(page, '/', port)
      await page.getByTestId('model-trigger').click()
      const input = page.getByTestId('model-filter')
      await expect(input).toBeVisible()
      await expect(page.locator('.find:has([data-testid="model-filter"]) > svg')).toBeVisible()
      const mock = await openMockup(context, 'chat.html', MOBILE)
      await mock.evaluate(() => (document.querySelector('#btnAll') as HTMLElement).click())
      const m = mock.locator('.sheet .find')
      await expect(m.locator('input')).toBeVisible()
      await blurBoth(page, mock)
      const diffs = await collect(async (cmp) => {
        await cmp(input, m.locator('input'), 'filter field', [...DEFAULT, 'min-height'])
        await cmp(page.locator('.find:has([data-testid="model-filter"]) > svg'), m.locator('> svg'), 'search icon', [...SIZE, 'color', 'left'])
      })
      expect(diffs, 'computed styles that differ from the mockup').toEqual([])
    } finally { s.kill() }
  })
})

// Compaction: chat.html compEl() (.cmp between two rules; running
// = a plain row with the dots; done = a foldable line that opens "The
// messages above stay readable. The model receives this summary:" and
// the stored checkpoint, rendered), state compfail (the sheet's texts).
test.describe('C10 compaction', () => {
  const SUMMARY = '**Invoice 0412** Follow-up sent nine days ago, no answer.'

  /** c1 has one exchange; two more questions reach the compaction trigger
   *  (stub PROMPT_TOKENS_BASE, as in m4-compaction). */
  async function ask(page: Page, q: string) {
    await page.getByTestId('composer-input').fill(q)
    await page.getByTestId('composer-input').press('Enter')
    const last = page.getByTestId('msg-assistant').last()
    await expect(last).toContainText(`${q}"`, { timeout: 15_000 })
    await expect(last).toHaveClass(/done/, { timeout: 15_000 })
  }

  test('a compressed conversation: a line between rules that opens the summary the model receives', async ({ page }) => {
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT, { checkpoint: SUMMARY })
    const line = page.getByTestId('compaction-done')
    await expect(line).toHaveText('Conversation compressed')
    await expect(line).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator('.cmp')).toHaveCount(1)
    const detail = page.getByTestId('compaction-summary')
    await expect(detail).toBeHidden()
    await line.click()
    await expect(line).toHaveAttribute('aria-expanded', 'true')
    await expect(detail).toContainText('The messages above stay readable. The model receives this summary:')
    await expect(detail.locator('strong')).toHaveText('Invoice 0412')
  })

  test('while it runs: "Compressing conversation…" with the dots, nothing to open', async ({ page }) => {
    const port = workerPort(8748)
    const s = await startStub(port, { PROMPT_TOKENS_BASE: '22000', COMPRESS_HANG: '1' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await ask(page, 'Second question')
      await ask(page, 'Third question')
      const run = page.getByTestId('compaction-running')
      await expect(run).toBeVisible({ timeout: 15_000 })
      await expect(run).toHaveText('Compressing conversation…')
      await expect(run.locator('.dots3')).toHaveCount(1)
      await expect(page.locator('.cmp button')).toHaveCount(0)
    } finally { s.kill() }
  })

  test('the failure sheet speaks as the mockup: "Later" / "Retry", the billing sentence', async ({ page }) => {
    const port = workerPort(8747)
    const s = await startStub(port, { PROMPT_TOKENS_BASE: '22000', FAIL_COMPRESSION: '3' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await ask(page, 'Second question')
      await ask(page, 'Third question')
      const modal = page.getByTestId('modal')
      await expect(modal).toBeVisible({ timeout: 15_000 })
      await expect(modal.locator('h3, h2').first()).toHaveText('Compression failed')
      await expect(modal).toContainText('Three attempts, no answer. Your conversation is intact, and compression will be offered again after the next message.')
      await expect(modal).toContainText('Retrying sends new requests to your server, which may be billed.')
      await expect(page.getByTestId('modal-cancel')).toHaveText('Later')
      await expect(page.getByTestId('modal-confirm')).toHaveText('Retry')
    } finally { s.kill() }
  })
})

test.describe('C10 style vs mockup', () => {
  test('the compressed line, its rules and its open summary match the mockup (state "comp")', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', PORT, { checkpoint: '**Invoice 0412** Follow-up sent nine days ago, no answer.' })
    const mock = await openMockup(context, 'chat.html', DESKTOP)
    await mock.evaluate('states.comp(); render()')
    const a = page.locator('.cmp'), m = mock.locator('.cmp')
    await blurBoth(page, mock)
    const diffs: string[] = []
    const cmp = async (x: ReturnType<Page['locator']>, y: ReturnType<Page['locator']>, name: string, props?: string[]) => {
      for (const d of await styleDiff(x.first(), y.first(), props)) diffs.push(`${name} — ${d}`)
    }
    await cmp(a, m, 'row', [...BOX, 'display', 'column-gap', 'align-items'])
    await cmp(a.locator('.lnb'), m.locator('.lnb'), 'line', [...DEFAULT, 'min-height'])
    await cmp(a.locator('.lnb svg').first(), m.locator('.lnb svg').first(), 'fold icon', [...SIZE, 'color'])
    // The two rules are the ::before / ::after of the row.
    const rule = (l: ReturnType<Page['locator']>) => l.first().evaluate((e) => {
      const s = getComputedStyle(e, '::before')
      return { content: s.content, height: s.height, background: s.backgroundColor }
    })
    expect(await rule(a), 'the rule left of the line').toEqual(await rule(m))
    await a.locator('.lnb').click()
    await m.locator('.lnb').click()
    // max-width is 68ch in both, but ch measures the current font's
    // "0" (Newsreader in the app, Georgia fallback in the mockup).
    await cmp(page.getByTestId('compaction-summary'), mock.locator('.cmp + .lnd'), 'open summary', DEFAULT)
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  })
})

// The stopped line survives a reload: a stopped
// answer stays visibly incomplete, so the user decides later whether to
// keep it or regenerate it. `stopped` is written on the assistant row; a
// stop before the first word still writes no row (nothing to keep).
test.describe('C11 stopped answers are kept', () => {
  /** After a reload the app opens a fresh conversation of Clea: back to
   *  c1, the seeded Studio Meridian conversation the question went to. */
  async function reopenC1(page: Page) {
    await page.getByRole('button', { name: 'Studio Meridian', exact: true }).click()
    await page.getByTestId('conv-list').getByText('Prepare the Tuesday meeting').click()
  }
  async function send(page: Page, text = 'What is the monthly cap?') {
    await page.getByTestId('composer-input').fill(text)
    await page.getByTestId('send-btn').click()
  }
  /** The assistant rows written by this test (the seeded ones, mid
   *  `<conv>-a`, left out), oldest first. */
  const rows = (page: Page) => page.evaluate(() => new Promise<{ content: string; stopped?: boolean }[]>((resolve, reject) => {
    const open = indexedDB.open('clea')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const all = open.result.transaction('messages').objectStore('messages').getAll()
      all.onsuccess = () => {
        type R = { role: string; mid?: string; content: string; stopped?: boolean }
        resolve((all.result as R[]).filter((r) => r.role === 'assistant' && !r.mid?.endsWith('-a')))
        open.result.close()
      }
    }
  }))

  test('stopped mid-answer: after a reload the text and "Answer stopped." + Regenerate are still there', async ({ page }) => {
    const port = workerPort(8742)
    const s = await startStub(port, { STREAM_DELAY_MS: '700' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await send(page)
      const msg = () => page.getByTestId('msg-assistant').last()
      await expect(msg()).toContainText('Hello!', { timeout: 10_000 })
      await page.getByTestId('stop-btn').click()
      await expect(msg().getByTestId('msg-stopped')).toBeVisible()
      const partial = (await msg().locator('.markdown').first().textContent())!.trim()
      await expect.poll(async () => (await rows(page)).map((r) => r.stopped)).toEqual([true])

      await reloadSettled(page)
      await reopenC1(page)
      await expect(msg()).toContainText(partial)
      const stp = msg().getByTestId('msg-stopped')
      await expect(stp.locator('span').first()).toHaveText('Answer stopped.')
      await expect(stp.getByRole('button')).toHaveText('Regenerate')
      await expect(page.getByTestId('msg-error')).toHaveCount(0)

      // Regenerated to the end: the new answer is complete, no stopped
      // line, and still none after a reload (the newest version is shown).
      // Sync V2 trees: the stopped answer stays in the database as the
      // older version (nothing is deleted) — the new row carries no mark.
      await stp.getByRole('button').click()
      await expect(page.getByTestId('send-btn')).toBeVisible({ timeout: 20_000 })
      await expect(msg()).toContainText('You said: "What is the monthly cap?"')
      await expect(msg().getByTestId('msg-stopped')).toHaveCount(0)
      await expect.poll(async () => (await rows(page)).map((r) => r.stopped ?? false)).toEqual([true, false])
      await reloadSettled(page)
      await reopenC1(page)
      await expect(msg()).toContainText('You said: "What is the monthly cap?"')
      await expect(page.getByTestId('msg-stopped')).toHaveCount(0)
    } finally { s.kill() }
  })

  test('a complete answer is not marked', async ({ page }) => {
    const port = workerPort(8743)
    const s = await startStub(port)
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await send(page)
      await expect(page.getByTestId('msg-assistant').last()).toContainText('You said: "What is the monthly cap?"')
      await expect.poll(async () => (await rows(page)).length).toBe(1)
      expect(await rows(page)).not.toContainEqual(expect.objectContaining({ stopped: expect.anything() }))
    } finally { s.kill() }
  })

  test('a stop before the first word still writes no row (the question alone is kept)', async ({ page }) => {
    const port = workerPort(8744)
    const s = await startStub(port, { WAIT_FIRST: '1' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await send(page)
      await expect(page.getByTestId('msg-assistant').last().getByTestId('msg-wait')).toBeVisible()
      await page.getByTestId('stop-btn').click()
      await expect(page.getByTestId('msg-stopped')).toHaveCount(1)
      await expect.poll(() => page.evaluate(() => new Promise<number>((resolve) => {
        const open = indexedDB.open('clea')
        open.onsuccess = () => {
          const all = open.result.transaction('messages').objectStore('messages').getAll()
          all.onsuccess = () => { resolve((all.result as { content: string }[]).filter((r) => r.content === 'What is the monthly cap?').length); open.result.close() }
        }
      }))).toBe(1) // the question is kept
      await reloadSettled(page)
      expect(await rows(page)).toEqual([])
    } finally { s.kill() }
  })
})

// The error block survives a reload too (before, the
// truncated answer of a failed stream was kept, its error block was gone
// after a reload, so the answer looked complete). Same rule as above: the
// row carries `error` and `errorKind` when the turn failed; Retry replaces
// the row, so they go with it. A failure before the first word still
// writes no row, unchanged.
test.describe('C12 failed answers keep their error block', () => {
  async function reopenC1(page: Page) {
    await page.getByRole('button', { name: 'Studio Meridian', exact: true }).click()
    await page.getByTestId('conv-list').getByText('Prepare the Tuesday meeting').click()
  }
  const rows = (page: Page) => page.evaluate(() => new Promise<{ content: string; error?: string; errorKind?: string }[]>((resolve, reject) => {
    const open = indexedDB.open('clea')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const all = open.result.transaction('messages').objectStore('messages').getAll()
      all.onsuccess = () => {
        type R = { role: string; mid?: string; content: string; error?: string; errorKind?: string }
        resolve((all.result as R[]).filter((r) => r.role === 'assistant' && !r.mid?.endsWith('-a')))
        open.result.close()
      }
    }
  }))

  test('cut mid-answer: after a reload the text and the same error block are still there; Retry clears it', async ({ page }) => {
    const port = workerPort(8716)
    const s = await startStub(port, { FAIL_STREAMS: '1' })
    try {
      await page.setViewportSize(DESKTOP)
      await seedApp(page, '/', port)
      await page.getByTestId('composer-input').fill('What is the monthly cap?')
      await page.getByTestId('send-btn').click()
      const msg = () => page.getByTestId('msg-assistant').last()
      const err = page.getByTestId('msg-error')
      await expect(err).toBeVisible({ timeout: 10_000 })
      await expect(msg()).toContainText('Hello!')
      const partial = (await msg().locator('.markdown').first().textContent())!.trim()
      const before = (await err.textContent())!.replace(/\s+/g, ' ').trim()
      await expect.poll(async () => (await rows(page)).map((r) => typeof r.error === 'string' && r.error.length > 0 && !!r.errorKind)).toEqual([true])

      await reloadSettled(page)
      await reopenC1(page)
      await expect(msg()).toContainText(partial)
      await expect(err).toBeVisible()
      expect((await err.textContent())!.replace(/\s+/g, ' ').trim()).toBe(before)

      // Retry (the stub fails once only): a complete answer, no error, and
      // still none after a reload. Sync V2 trees: the failed answer had
      // text, so it stays in the database as the older version.
      await page.getByTestId('retry').click()
      await expect(page.getByTestId('send-btn')).toBeVisible({ timeout: 20_000 })
      await expect(msg()).toContainText('You said: "What is the monthly cap?"')
      await expect(err).toHaveCount(0)
      await expect.poll(async () => (await rows(page)).map((r) => r.error ?? null)).toEqual(['network error', null])
      await reloadSettled(page)
      await reopenC1(page)
      await expect(msg()).toContainText('You said: "What is the monthly cap?"')
      await expect(err).toHaveCount(0)
    } finally { s.kill() }
  })
})
