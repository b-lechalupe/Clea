// the web search line in the chat.
// A finished search says what was searched: "Web search: {query}",
// the globe icon of the mockups (chat `web`); folded, it
// lists the sources as links that open in a new tab (http(s) only, never
// a javascript: address a provider might return). The line keeps its
// links in the stored answer. A failed search is a plain line, nothing
// to unfold. The chat mockup has no web line: its look is the wiki
// line's own style test), the links are the mockup's `.lnd .link`.
//
// The stub plays the chat model (TOOL_SEQUENCE: one web_search) AND a
// self-hosted SearXNG (GET /search?format=json) at the address stored in
// the settings; there is no managed provider in the web runtime.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, reloadSettled } from '../helpers/stub'
import { seedApp } from '../helpers/seed'
import { workerPort } from '../helpers/ports'
import { openMockup, styleDiff, blurBoth, DEFAULT, SIZE, BOX } from '../helpers/style-compare'

const DESKTOP = { width: 1280, height: 844 }
const QUERY = 'price of copper'
const SOURCES = [
  { title: 'Copper price — LME', url: 'https://www.lme.com/en/metals/non-ferrous/copper' },
  { title: 'Copper on the rise', url: 'http://example.org/copper' },
]
const on = (port: number, selfKey = '') => ({ mode: 'self', provider: 'perplexity', apiKey: '', url: `http://127.0.0.1:${port}`, accepted: ['self'], selfKey })

/** A stub with one web_search round; the app seeded with search on. */
async function searched(page: Page, context: BrowserContext, base: number, env: Record<string, string> = {}, queries = [QUERY], selfKey = '') {
  const port = workerPort(base)
  const seq = queries.map((query) => ({ name: 'web_search', args: { query } }))
  const stub = await startStub(port, { TOOLS: '1', TOOL_SEQUENCE: JSON.stringify(seq), ...env })
  await page.setViewportSize(DESKTOP)
  await seedApp(page, '/', port, { settings: { webSearch: on(port, selfKey) } })
  await page.getByTestId('composer-input').fill('What is the price of copper?')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.locator('.msg.a.done')).toHaveCount(2, { timeout: 15_000 })
  return { stub, port, line: page.getByTestId('msg-assistant').last().getByTestId('tool-activity').first() }
}

/** The stored toolActivity of the last assistant row (IndexedDB). */
const storedMarks = (page: Page) => page.evaluate(() => new Promise<unknown[]>((resolve) => {
  const open = indexedDB.open('clea')
  open.onsuccess = () => {
    const all = open.result.transaction('messages').objectStore('messages').getAll()
    all.onsuccess = () => {
      const rows = (all.result as { role: string; toolActivity?: unknown[] }[]).filter((r) => r.role === 'assistant' && r.toolActivity)
      resolve(rows.at(-1)?.toolActivity ?? [])
      open.result.close()
    }
  }
}))

let stub: ChildProcess | undefined
test.afterEach(() => { stub?.kill(); stub = undefined })

test.describe('WS5 the web search line', () => {
  test('"Web search: {query}", folded; open: the sources, links to a new tab', async ({ page, context }) => {
    const r = await searched(page, context, 8745)
    stub = r.stub
    const btn = r.line.locator('.lnb')
    await expect(btn).toHaveText(`Web search: ${QUERY}`)
    await expect(btn).toHaveAttribute('aria-expanded', 'false')
    // The engine got the query (the line is not a fake).
    const sent = await (await fetch(`http://127.0.0.1:${r.port}/last-search`)).json() as { q: string; format: string }
    expect(sent).toMatchObject({ q: QUERY, format: 'json' })

    await btn.click()
    const links = r.line.locator('.lnd a')
    await expect(links).toHaveText(SOURCES.map((s) => s.title))
    for (const [i, s] of SOURCES.entries()) {
      await expect(links.nth(i)).toHaveAttribute('href', s.url)
      await expect(links.nth(i)).toHaveAttribute('target', '_blank')
      await expect(links.nth(i)).toHaveAttribute('rel', /noopener/)
      await expect(links.nth(i)).toHaveAttribute('rel', /noreferrer/)
    }
    // The provider's javascript: result never becomes a link.
    await expect(r.line.locator('a[href^="javascript"]')).toHaveCount(0)
    await expect(r.line).not.toContainText('Trap')
    await expect(r.line).not.toContainText('{')
  })

  test('the stored answer keeps the line and its links', async ({ page, context }) => {
    const r = await searched(page, context, 8761)
    stub = r.stub
    await expect.poll(async () => storedMarks(page)).toEqual([
      expect.objectContaining({ name: 'web_search', done: true, detail: QUERY, links: SOURCES }),
    ])
    // The DB row survives a reload as is (no proxies, no lost field).
    await reloadSettled(page)
    expect(await storedMarks(page)).toEqual([expect.objectContaining({ links: SOURCES })])
  })

  test('a failed search: the line says what was searched, nothing to unfold', async ({ page, context }) => {
    const r = await searched(page, context, 8762, { SEARCH_STATUS: '403' })
    stub = r.stub
    await expect(r.line).toHaveText(`Web search: ${QUERY}`)
    await expect(r.line.locator('button')).toHaveCount(0)
    await expect(r.line.locator('a')).toHaveCount(0)
  })

  test('the line of an old answer follows the language of the app', async ({ page, context }) => {
    const r = await searched(page, context, 8763)
    stub = r.stub
    await page.getByTestId('open-settings').click()
    // The language is a choice field that waits for Save ().
    await page.getByTestId('settings-language').getByTestId('choice-trigger').click()
    await page.getByTestId('choice-option').filter({ hasText: 'Français' }).click()
    await page.getByTestId('save-settings').click()
    await expect(page.getByTestId('msg-assistant').last().getByTestId('tool-activity').first().locator('.lnb')).toHaveText(`Recherche web : ${QUERY}`)
  })
})

// A model doing research chains many searches;
// one line per search drowned the answer. Consecutive searches at the
// same spot fold into ONE line, like the wiki reads: "Web search,
// 3 searches"; open, each query in « » followed by its sources. A lone
// search keeps "Web search: {query}".
test.describe('WS8 consecutive searches fold into one line', () => {
  const QUERIES = ['price of copper', 'copper LME November', 'copper stock China']

  test('three searches in a row: one line, the count; open: each query, then its sources', async ({ page, context }) => {
    const r = await searched(page, context, 8710, {}, QUERIES)
    stub = r.stub
    const lines = page.getByTestId('msg-assistant').last().getByTestId('tool-activity')
    await expect(lines).toHaveCount(1)
    const btn = r.line.locator('.lnb')
    await expect(btn).toHaveText('Web search, 3 searches')
    await btn.click()
    const items = QUERIES.flatMap((q) => [`« ${q} »`, ...SOURCES.map((s) => s.title)])
    await expect(r.line.locator('.lnd li')).toHaveText(items)
    await expect(r.line.locator('.lnd a')).toHaveCount(QUERIES.length * SOURCES.length)
    await expect(r.line.locator('.lnd a').first()).toHaveAttribute('href', SOURCES[0].url)
  })

  test('a failed search in the run shows its query, without sources', async ({ page, context }) => {
    const r = await searched(page, context, 8711, { SEARCH_STATUS: '403' }, QUERIES.slice(0, 2))
    stub = r.stub
    await expect(r.line.locator('.lnb')).toHaveText('Web search, 2 searches')
    await r.line.locator('.lnb').click()
    await expect(r.line.locator('.lnd li')).toHaveText(QUERIES.slice(0, 2).map((q) => `« ${q} »`))
    await expect(r.line.locator('.lnd a')).toHaveCount(0)
  })

  test('a web search next to wiki reads stays its own line', async ({ page, context }) => {
    const port = workerPort(8713)
    stub = await startStub(port, { TOOLS: '1', TOOL_SEQUENCE: JSON.stringify([
      { name: 'wiki_search', args: { query: 'copper' } },
      { name: 'web_search', args: { query: QUERY } },
      { name: 'wiki_search', args: { query: 'suppliers' } },
    ]) })
    await page.setViewportSize(DESKTOP)
    await seedApp(page, '/', port, { settings: { webSearch: on(port) } })
    await page.getByTestId('composer-input').fill('What is the price of copper?')
    await page.getByTestId('composer-input').press('Enter')
    await expect(page.locator('.msg.a.done')).toHaveCount(2, { timeout: 15_000 })
    const lines = page.getByTestId('msg-assistant').last().getByTestId('tool-activity').locator('.lnb')
    await expect(lines).toHaveText(['Wiki consulted, 1 search', `Web search: ${QUERY}`, 'Wiki consulted, 1 search'])
  })
})

// A private SearXNG behind a pre-shared key, sent
// as a Bearer token (the browser preflights it: the stub, like the guide's
// nginx, answers OPTIONS without the key).
test.describe('WS6 the access key', () => {
  test('the key rides as a Bearer token and the search works', async ({ page, context }) => {
    const r = await searched(page, context, 8714, { SEARCH_KEY: 's3cret' }, [QUERY], 's3cret')
    stub = r.stub
    await expect(r.line.locator('.lnb')).toHaveText(`Web search: ${QUERY}`)
    const sent = await (await fetch(`http://127.0.0.1:${r.port}/last-search`)).json() as { auth: string }
    expect(sent.auth).toBe('Bearer s3cret')
    await r.line.locator('.lnb').click()
    await expect(r.line.locator('.lnd a')).toHaveCount(SOURCES.length)
  })

  test('no key for a server that wants one: a plain line, no sources', async ({ page, context }) => {
    const r = await searched(page, context, 8715, { SEARCH_KEY: 's3cret' })
    stub = r.stub
    await expect(r.line).toHaveText(`Web search: ${QUERY}`)
    await expect(r.line.locator('a')).toHaveCount(0)
    const sent = await (await fetch(`http://127.0.0.1:${r.port}/last-search`)).json() as { auth: string | null }
    expect(sent.auth).toBeNull()
  })
})

test.describe('WS5 style vs mockup', () => {
  test('the globe icon, the line and its source links match the mockup', async ({ page, context }) => {
    const r = await searched(page, context, 8769)
    stub = r.stub
    const mock = await openMockup(context, 'chat.html', DESKTOP)
    // Mockup default state: the last answer's second line is "Wiki consulted, 2 searches".
    const mline = mock.locator('.m.a.last .ln').nth(1)
    await blurBoth(page, mock)
    const diffs: string[] = []
    const cmp = async (a: ReturnType<Page['locator']>, m: ReturnType<Page['locator']>, name: string, props?: string[]) => {
      for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
    }
    await cmp(r.line.locator('.lnb'), mline.locator('.lnb'), 'line button', [...DEFAULT, 'min-height'])
    await cmp(r.line.locator('.lnb svg').first(), mline.locator('.lnb svg').first(), 'icon', [...SIZE, 'color'])
    // The mockup's globe (its icon set's `web` path), not the generic tool icon.
    const globe = await mock.evaluate(() => {
      const s = [...document.scripts].map((x) => x.textContent ?? '').join('\n')
      return /web:'([^']+)'/.exec(s)?.[1] ?? ''
    })
    expect(globe, 'the mockup still has its web icon').toContain('<circle')
    const ours = await r.line.locator('.lnb svg').first().evaluate((e) => e.innerHTML.replace(/\s+/g, ' '))
    const norm = (h: string) => h.replace(/\s*\/?>\s*/g, '>').replace(/<\/(circle|path)>/g, '').replace(/\s+/g, ' ')
    expect(norm(ours)).toBe(norm(globe))
    await r.line.locator('.lnb').click()
    await mline.locator('.lnb').click()
    await page.mouse.move(0, 0)
    await mock.mouse.move(0, 0)
    await cmp(r.line.locator('.lnd'), mline.locator('.lnd'), 'open list', DEFAULT)
    await cmp(r.line.locator('.lnd ul'), mline.locator('.lnd ul'), 'list', BOX)
    await cmp(r.line.locator('.lnd a'), mline.locator('.lnd .link'), 'source link', [...DEFAULT, 'min-height'])
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  })
})
