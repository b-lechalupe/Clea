// The "Web search" card of settings (since it waits for Save) (section Web,
// [data-card="search"]): the modes Off / Self-hosted,
// the flow line "what leaves → to whom", the disclosure the first time a
// mode is enabled (in the card on a desktop, a bottom sheet on a phone),
// then the mode's fields. Built as its own component so the settings
// round moves it as is. Differences with the mockup: no managed mode in
// the web runtime (Perplexity fails the
// browser's CORS preflight; it returns with Tauri); a stored "provider"
// choice loads as off. The self-hosted mode is SearXNG; the hint drops
// "A tutorial is in the help." (no help yet); the extra headers
// field is set aside.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, completeOnboarding, reloadSettled } from '../helpers/stub'
import { workerPort } from '../helpers/ports'
import { openMockup, styleDiff, blurBoth, BOX, DEFAULT, SIZE } from '../helpers/style-compare'

const PORT = workerPort(8741)
const DESKTOP = { width: 1280, height: 844 }
const MOBILE = { width: 390, height: 844 }

let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

/** The settings button lives in the sidebar, an overlay to open first on a
 *  phone; the card is in the Web section (settings shell). */
async function openSettings(page: Page, section: string | null = 'web') {
  const menu = page.getByTestId('menu-btn')
  if (await menu.isVisible()) await menu.click()
  await page.getByTestId('open-settings').click()
  if (section) await page.getByTestId(`settings-nav-${section}`).click()
}

/** Onboard, open the settings, return the web search card. */
async function openCard(page: Page, size = DESKTOP) {
  await page.setViewportSize(size)
  await completeOnboarding(page, PORT)
  await openSettings(page, 'web')
  const card = page.getByTestId('web-search-card')
  await card.scrollIntoViewIfNeeded()
  await expect(card).toBeVisible()
  return card
}

/** The mockup's settings, on the Web section; returns its search card. */
async function mockCard(context: BrowserContext, size = DESKTOP) {
  const m = await openMockup(context, 'settings.html', size)
  await m.locator('#btnSet, #btnSetM').locator('visible=true').first().click() // the mockup opens on the chat
  await m.locator('.nav-item[data-go="web"]').click()
  const card = m.locator('[data-card="search"]')
  await expect(card).toBeVisible()
  return { m, card }
}

const seg = (card: ReturnType<Page['locator']>, name: string) => card.getByRole('radio', { name })
/** The stored settings row (kv 'app'). */
const stored = (page: Page) => page.evaluate(() => new Promise<Record<string, unknown>>((resolve) => {
  const open = indexedDB.open('clea')
  open.onsuccess = () => {
    const g = open.result.transaction('kv').objectStore('kv').get('app')
    g.onsuccess = () => { resolve((g.result?.value ?? {}) as Record<string, unknown>); open.result.close() }
  }
}))
/** The tool names of the last chat request the stub saw. */
type Body = { messages?: { role: string; content: string }[]; tools?: { function: { name: string } }[] }
const last = async () => await (await fetch(`http://127.0.0.1:${PORT}/last`)).json() as Body
const lastAsked = async () => (await last()).messages?.filter((m) => m.role === 'user').at(-1)?.content
async function ask(page: Page, text: string) {
  await page.getByTestId('composer-input').fill(text)
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('send-btn')).toBeVisible({ timeout: 20_000 })
}
let asked = 0
// Per test: each test is a fresh browser, so its first exchange has a title request again.
test.beforeEach(() => { asked = 0 })
async function wireTools(page: Page): Promise<string[]> {
  if (asked === 0) {
    // The first exchange is followed by the title request, which lands last
    // on /last: let it pass once, so the checks below see chat requests only.
    await ask(page, 'Hello')
    await expect.poll(lastAsked).toMatch(/^Question: /)
  }
  const text = `A question ${++asked}`
  await ask(page, text)
  await expect.poll(lastAsked).toBe(text)
  return ((await last()).tools ?? []).map((t) => t.function.name)
}

test.describe('WS4 the web search card', () => {
  test('off by default: the header, the two modes, "Nothing leaves this device."', async ({ page, context }) => {
    const card = await openCard(page)
    const { card: mcard } = await mockCard(context)
    await expect(card.locator('.feat-h b')).toHaveText((await mcard.locator('.feat-h b').textContent())!)
    await expect(card.locator('.feat-h small')).toHaveText((await mcard.locator('.feat-h small').textContent())!)
    // No managed mode in the web runtime.
    await expect(card.getByRole('radio')).toHaveText(['Off', 'Self-hosted'])
    await expect(seg(card, 'Off')).toHaveAttribute('aria-checked', 'true')
    await expect(card.locator('.flow .fx')).toHaveText('Nothing leaves this device.')
    await expect(card.locator('.flow').getByRole('button')).toHaveCount(0) // no "Details" while off
    await expect(card.locator('input')).toHaveCount(0)
  })

  test('"Self-hosted" the first time: the disclosure first; "Not now" keeps it off, "Turn on" turns it on', async ({ page, context }) => {
    const card = await openCard(page)
    const { card: mcard } = await mockCard(context)
    await seg(card, 'Self-hosted').click()
    await mcard.getByRole('radio', { name: 'Self-hosted' }).click()
    const disc = card.locator('.disc')
    await expect(disc.locator('h3')).toHaveText('Turn on web search')
    const facts = (l: ReturnType<Page['locator']>) => l.locator('.facts > div').evaluateAll((els) => els.map((e) => e.textContent?.replace(/\s+/g, ' ').trim()))
    expect(await facts(disc)).toEqual(await facts(mcard.locator('.disc')))
    await expect(disc.getByRole('button')).toHaveText(['Not now', 'Turn on'])
    await expect(card.locator('input')).toHaveCount(0) // the fields wait behind the disclosure
    await disc.getByRole('button', { name: 'Not now' }).click()
    await expect(card.locator('.disc')).toHaveCount(0)
    await expect(seg(card, 'Off')).toHaveAttribute('aria-checked', 'true')

    await seg(card, 'Self-hosted').click()
    await card.locator('.disc').getByRole('button', { name: 'Turn on' }).click()
    await expect(seg(card, 'Self-hosted')).toHaveAttribute('aria-checked', 'true')
    const url = card.getByLabel('Engine address')
    await expect(url).toHaveAttribute('placeholder', 'http://localhost:8080')
    await expect(card.locator('.hint')).toHaveText('For example SearXNG.')
    await expect(card.locator('.flow .fx')).toHaveText('Address needed')
    await url.fill('http://searx.lan:8080')
    await expect(card.locator('.flow .fx')).toHaveText('Your queries → searx.lan:8080')
    // "Details" (only while on) shows the same facts again, to read: one "Close".
    const details = card.locator('.flow').getByRole('button', { name: /Privacy details/ })
    await expect(details).toHaveText('Details')
    await details.click()
    await expect(card.locator('.disc h3')).toHaveText('Data and privacy')
    await expect(card.locator('.disc').getByRole('button')).toHaveText(['Close'])
    await card.locator('.disc').getByRole('button', { name: 'Close' }).click()
    await expect(card.locator('.disc')).toHaveCount(0)
    await expect(seg(card, 'Self-hosted')).toHaveAttribute('aria-checked', 'true')
    await expect(card.getByLabel('Engine address')).toHaveValue('http://searx.lan:8080')
  })

  // An optional access key for a private instance,
  // sent as a Bearer token. It is a plain row under the
  // address, "Access key", in place of the mockup's "Extra
  // headers" (one pre-shared key, not free headers).
  test('An optional access key under the address, hidden like a password, kept per device', async ({ page }) => {
    let card = await openCard(page)
    await seg(card, 'Self-hosted').click()
    await card.locator('.disc').getByRole('button', { name: 'Turn on' }).click()
    const key = card.getByLabel('Access key')
    await expect(key).toHaveAttribute('type', 'password')
    await expect(key).toHaveAttribute('autocomplete', 'off')
    await expect(key).toHaveAttribute('placeholder', 'Optional')
    await expect(card.locator('.mono')).toHaveCount(2) // address + key, the same field look
    await card.getByLabel('Engine address').fill('http://searx.lan:8080')
    await key.fill('s3cret')
    await expect(card.locator('.flow .fx')).toHaveText('Your queries → searx.lan:8080')
    await page.getByTestId('save-settings').click() // The card waits for Save
    await expect.poll(async () => (await stored(page)).webSearch).toMatchObject({ mode: 'self', url: 'http://searx.lan:8080', selfKey: 's3cret' })
    await reloadSettled(page)
    await openSettings(page)
    card = page.getByTestId('web-search-card')
    await expect(card.getByLabel('Access key')).toHaveValue('s3cret')
  })

  test('kept per device: the mode and the address survive a reload; an accepted mode does not ask again', async ({ page }) => {
    let card = await openCard(page)
    await seg(card, 'Self-hosted').click()
    await card.locator('.disc').getByRole('button', { name: 'Turn on' }).click()
    await card.getByLabel('Engine address').fill('http://searx.lan:8080')
    await page.getByTestId('save-settings').click() // The card waits for Save
    await expect.poll(async () => (await stored(page)).webSearch).toMatchObject({ mode: 'self', url: 'http://searx.lan:8080', accepted: ['self'] })
    await reloadSettled(page)
    await openSettings(page)
    card = page.getByTestId('web-search-card')
    await expect(seg(card, 'Self-hosted')).toHaveAttribute('aria-checked', 'true')
    await expect(card.getByLabel('Engine address')).toHaveValue('http://searx.lan:8080')
    await seg(card, 'Off').click()
    await seg(card, 'Self-hosted').click()
    await expect(card.locator('.disc')).toHaveCount(0)
    await expect(card.getByLabel('Engine address')).toHaveValue('http://searx.lan:8080')
  })

  test('A stored managed choice (from before) loads as off, its key kept', async ({ page }) => {
    let card = await openCard(page)
    // What the web search card stored for a user of the managed mode.
    await page.evaluate(() => new Promise<void>((resolve) => {
      const open = indexedDB.open('clea')
      open.onsuccess = () => {
        const store = open.result.transaction('kv', 'readwrite').objectStore('kv')
        const g = store.get('app')
        g.onsuccess = () => {
          const row = g.result
          row.value.webSearch = { mode: 'provider', provider: 'perplexity', apiKey: 'pplx-old', url: '', accepted: ['provider'] }
          store.put(row).onsuccess = () => { open.result.close(); resolve() }
        }
      }
    }))
    await page.getByTestId('close-settings').click()
    await reloadSettled(page)
    expect(await wireTools(page)).not.toContain('web_search')
    await openSettings(page)
    card = page.getByTestId('web-search-card')
    await expect(seg(card, 'Off')).toHaveAttribute('aria-checked', 'true')
    await expect(card.getByRole('radio')).toHaveText(['Off', 'Self-hosted'])
    // Not erased: the key waits for the Tauri version.
    expect((await stored(page)).webSearch).toMatchObject({ apiKey: 'pplx-old' })
  })

  test('the chat sends web_search only once the mode is on AND the address filled in', async ({ page }) => {
    const card = await openCard(page)
    // A change waits for Save; nothing changed → Back to chat.
    const close = async () => {
      const save = page.getByTestId('save-settings')
      if (await save.isVisible()) await save.click()
      else await page.getByTestId('settings-leave').click()
      await expect(page.getByTestId('settings')).toBeHidden()
    }
    await close()
    expect(await wireTools(page)).not.toContain('web_search')

    await openSettings(page)
    await seg(card, 'Self-hosted').click()
    await card.locator('.disc').getByRole('button', { name: 'Turn on' }).click()
    await close()
    expect(await wireTools(page), 'no address yet: off').not.toContain('web_search')

    await openSettings(page)
    await card.getByLabel('Engine address').fill('http://searx.lan:8080')
    await close()
    expect(await wireTools(page)).toContain('web_search')

    await openSettings(page)
    await seg(card, 'Off').click()
    await close()
    expect(await wireTools(page)).not.toContain('web_search')
  })

  // The web card waits for Save like
  // the rest of the panel; only the consent ("Turn on") is kept at once —
  // it is not a setting, Cancel does not ask for it again.
  test('A change waits for Save; Cancel puts the mode back and keeps the consent', async ({ page }) => {
    let card = await openCard(page)
    await seg(card, 'Self-hosted').click()
    await card.locator('.disc').getByRole('button', { name: 'Turn on' }).click()
    await card.getByLabel('Engine address').fill('http://searx.lan:8080')
    await expect(page.getByTestId('settings-foot-text')).toHaveText('Unsaved changes')
    expect((await stored(page)).webSearch).toMatchObject({ mode: 'off' })
    await page.getByTestId('settings-cancel').click()
    await expect(page.getByTestId('settings')).toBeHidden()
    expect((await stored(page)).webSearch).toMatchObject({ mode: 'off', url: '' })
    await openSettings(page)
    card = page.getByTestId('web-search-card')
    await expect(seg(card, 'Off')).toHaveAttribute('aria-checked', 'true')
    await seg(card, 'Self-hosted').click()
    await expect(card.locator('.disc')).toHaveCount(0) // already accepted on this device
    await expect(card.getByLabel('Engine address')).toHaveValue('')
  })

  test('The Web status line follows the saved mode', async ({ page }) => {
    const card = await openCard(page)
    await expect(page.getByTestId('settings-nav-web').locator('em')).toHaveText('Off')
    await seg(card, 'Self-hosted').click()
    await card.locator('.disc').getByRole('button', { name: 'Turn on' }).click()
    await card.getByLabel('Engine address').fill('http://searx.lan:8080')
    await expect(page.getByTestId('settings-nav-web').locator('em')).toHaveText('Search')
    await page.getByTestId('save-settings').click()
    await openSettings(page)
    await expect(page.getByTestId('settings-nav-web').locator('em')).toHaveText('Search')
  })

  test('phone: the disclosure is a bottom sheet with the same words', async ({ page, context }) => {
    const card = await openCard(page, MOBILE)
    const { m, card: mcard } = await mockCard(context, MOBILE)
    await seg(card, 'Self-hosted').click()
    await mcard.getByRole('radio', { name: 'Self-hosted' }).click()
    const sheet = page.getByTestId('web-search-disclosure')
    await expect(sheet).toBeVisible()
    await expect(sheet.locator('h3, h2').first()).toHaveText('Turn on web search')
    const facts = (l: ReturnType<Page['locator']>) => l.locator('.facts > div').evaluateAll((els) => els.map((e) => e.textContent?.replace(/\s+/g, ' ').trim()))
    expect(await facts(sheet)).toEqual(await facts(m.locator('#sheet')))
    await sheet.getByRole('button', { name: 'Turn on' }).click()
    await expect(sheet).toBeHidden()
    await expect(seg(card, 'Self-hosted')).toHaveAttribute('aria-checked', 'true')
  })
})

test.describe('WS4 style vs mockup', () => {
  for (const size of [DESKTOP, MOBILE]) {
    const tag = size === DESKTOP ? 'desktop' : 'phone'
    test(`${tag}: the card, off and with the address field, matches the mockup`, async ({ page, context }) => {
      const card = await openCard(page, size)
      const { m, card: mcard } = await mockCard(context, size)
      await blurBoth(page, m)
      const diffs: string[] = []
      const cmp = async (a: ReturnType<Page['locator']>, b: ReturnType<Page['locator']>, name: string, props?: string[]) => {
        for (const d of await styleDiff(a.first(), b.first(), props)) diffs.push(`${name} — ${d}`)
      }
      await cmp(card, mcard, 'card', BOX)
      await cmp(card.locator('.feat'), mcard.locator('.feat'), 'feature block', BOX)
      await cmp(card.locator('.feat-h svg'), mcard.locator('.feat-h svg'), 'icon', [...SIZE, 'color'])
      await cmp(card.locator('.feat-h b'), mcard.locator('.feat-h b'), 'title', DEFAULT)
      await cmp(card.locator('.feat-h small'), mcard.locator('.feat-h small'), 'subtitle', DEFAULT)
      await cmp(card.getByRole('radio').first(), mcard.getByRole('radio').first(), 'mode button', [...DEFAULT, 'min-height'])
      await cmp(card.locator('.flow'), mcard.locator('.flow'), 'flow line', DEFAULT)
      // On with the address field (the mockup: same clicks).
      await seg(card, 'Self-hosted').click()
      await mcard.getByRole('radio', { name: 'Self-hosted' }).click()
      const ok = async (p: Page, root: ReturnType<Page['locator']>) => (size === MOBILE ? p.locator('#sheet, [data-testid="web-search-disclosure"]') : root.locator('.disc')).getByRole('button', { name: 'Turn on' }).click()
      if (size === DESKTOP) {
        await cmp(card.locator('.disc'), mcard.locator('.disc'), 'disclosure', DEFAULT)
        await cmp(card.locator('.disc h3'), mcard.locator('.disc h3'), 'disclosure title', DEFAULT)
        await cmp(card.locator('.disc .btn.cta'), mcard.locator('.disc .btn.cta'), 'Turn on', [...DEFAULT, 'min-height'])
      }
      await ok(page, card)
      await ok(m, mcard)
      await page.mouse.move(0, 0)
      await m.mouse.move(0, 0)
      await blurBoth(page, m)
      await cmp(card.locator('.row.stack').first(), mcard.locator('[data-opt="search:self"] .row.stack').first(), 'field row', BOX)
      await cmp(card.locator('.row.stack label').first(), mcard.locator('[data-opt="search:self"] .row.stack label').first(), 'field label', DEFAULT)
      await cmp(card.getByLabel('Engine address'), mcard.locator('#searchUrl'), 'address field', [...DEFAULT, 'min-height'])
      await cmp(card.locator('.hint'), mcard.locator('[data-opt="search:self"] .hint'), 'hint', DEFAULT)
      expect(diffs, 'computed styles that differ from the mockup').toEqual([])
    })
  }
})
