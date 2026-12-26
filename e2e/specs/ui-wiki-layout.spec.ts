// Wiki screen against e2e/mockups/wiki.html, unit by unit.
// Each describe block is one unit:
// run one with `npm run test:e2e -- ui-wiki-layout`.
//
// The app is seeded with the mockup's own entries, read from the mockup
// page (its `entries` array): same titles, texts, authors, tags, ages and
// revisions on both sides.
import { test, expect, type ChildProcess, type Page, type BrowserContext } from '@playwright/test'
import { startStub, reloadSettled } from '../helpers/stub'
import { seedApp } from '../helpers/seed'
import { workerPort } from '../helpers/ports'
import { settle } from '../helpers/settle'
import { openMockup, styleDiff, blurBoth, BOX, DEFAULT, SIZE } from '../helpers/style-compare'

const PORT = workerPort(8746)
const DESKTOP = { width: 1280, height: 844 }
const MOBILE = { width: 390, height: 844 }
let stub: ChildProcess
test.beforeAll(async () => { stub = await startStub(PORT) })
test.afterAll(() => stub?.kill())

type SeedEntry = NonNullable<Parameters<typeof seedApp>[3]>['wiki'] extends (infer T)[] | undefined ? T : never

/** The mockup's entries, as seed rows (revisions oldest first). */
async function mockEntries(context: BrowserContext): Promise<SeedEntry[]> {
  const m = await openMockup(context, 'wiki.html', DESKTOP)
  const rows = await m.evaluate(`entries.map(e => ({
    id: 'w-' + e.id, namespace: e.ns, title: e.title, content: e.content, source: e.source, tags: e.tags,
    hoursAgo: (Date.now() - e.at) / 3600000,
    revisions: e.revs.slice().reverse().map(r => ({ title: r.title, content: r.content, hoursAgo: (Date.now() - r.at) / 3600000 })),
  }))`) as SeedEntry[]
  await m.close()
  return rows
}

/** Seed the mockup's entries, open the wiki from the chat. */
async function openWiki(page: Page, context: BrowserContext, opts: { size?: typeof DESKTOP; active?: 'root' | 'meridian'; wiki?: SeedEntry[] } = {}) {
  await page.setViewportSize(opts.size ?? DESKTOP)
  await seedApp(page, '/', PORT, { wiki: opts.wiki ?? await mockEntries(context), active: opts.active })
  await page.getByTestId('open-wiki').click()
  await expect(page.getByTestId('wiki')).toBeVisible()
  await page.mouse.move(0, 0) // "New entry" takes the topbar button's place under the pointer
}

/** Each list row as [title, text, meta], app or mockup. The mockup writes
 *  the straight apostrophe, the app's French the typographic one. */
const rowsOf = (p: Page, sel: string) => p.locator(sel).evaluateAll((els) => els.map((e) => [
  e.querySelector('b')?.textContent?.trim() ?? '',
  e.querySelector('.sn')?.textContent?.trim() ?? '',
  e.querySelector('.mt2')?.textContent?.trim().replace(/’/g, "'") ?? '',
]))

// Wiki.html .w-head, renderList(), renderItems().
test.describe('W1 header and list', () => {
  test('the header: back, "Wiki" over the scope, "New entry"', async ({ page, context }) => {
    await openWiki(page, context)
    const head = page.locator('.w-head')
    await expect(head.locator('h1')).toHaveText('Wiki')
    await expect(page.getByTestId('wiki-scope')).toHaveText('Studio Meridian and Clea')
    await expect(page.getByTestId('wiki-scope').locator('.wi-ico')).toHaveCount(1)
    await expect(page.getByTestId('wiki-new')).toHaveText('New entry')
    await expect(page.getByTestId('wiki-new')).toHaveAttribute('aria-label', 'New entry')
    await expect(page.getByTestId('wiki-back')).toHaveAttribute('aria-label', 'Back to the chat')
  })

  test('the rows say what the mockup says: title, plain text, "3 h ago, by the assistant", same order', async ({ page, context }) => {
    await openWiki(page, context)
    const mock = await openMockup(context, 'wiki.html', DESKTOP)
    await expect(page.getByTestId('wiki-entry')).toHaveCount(await mock.locator('.we').count())
    expect(await rowsOf(page, '[data-testid="wiki-entry"]')).toEqual(await rowsOf(mock, '.we'))
    // A project entry wears the folder, a Clea entry the star.
    await expect(page.getByTestId('wiki-entry').filter({ hasText: 'Writing preferences' }).locator('.wi-ico.home')).toHaveCount(1)
    await expect(page.getByTestId('wiki-entry').filter({ hasText: 'Rates and conditions' }).locator('.wi-ico:not(.home)')).toHaveCount(1)
  })

  test('the filter All / This project / Clea', async ({ page, context }) => {
    await openWiki(page, context)
    const filter = page.getByTestId('wiki-filter')
    await expect(filter.getByRole('radio')).toHaveText(['All', 'This project', 'Clea'])
    await expect(filter.getByRole('radio', { name: 'All' })).toHaveAttribute('aria-checked', 'true')
    await filter.getByRole('radio', { name: 'This project' }).click()
    await expect(page.getByTestId('wiki-entry').locator('b')).toHaveText(['Cosine similarity and semantic search', 'Rates and conditions', 'Equipment budget', 'Vasseur bookshop'])
    await filter.getByRole('radio', { name: 'Clea' }).click()
    await expect(page.getByTestId('wiki-entry').locator('b')).toHaveText(['Writing preferences', 'Home equipment'])
  })

  test('in Clea: no filter, no icon on the rows, the scope says "Clea"', async ({ page, context }) => {
    await openWiki(page, context, { active: 'root' })
    await expect(page.getByTestId('wiki-scope')).toHaveText('Clea')
    await expect(page.getByTestId('wiki-filter')).toHaveCount(0)
    await expect(page.getByTestId('wiki-entry')).toHaveCount(2)
    await expect(page.getByTestId('wiki-entry').locator('.wi-ico')).toHaveCount(0)
  })

  test('search: title, text and tags, never the embedded images; clear button; the no-match sentence', async ({ page, context }) => {
    await openWiki(page, context)
    const q = page.getByTestId('wiki-search')
    const clear = page.getByTestId('wiki-search-clear')
    await expect(clear).toBeHidden()
    await q.fill('deposit')
    await expect(page.getByTestId('wiki-entry').locator('b')).toHaveText(['Rates and conditions'])
    await q.fill('budget') // a tag of "Equipment budget", and a word of "Cosine similarity…"
    await expect(page.getByTestId('wiki-entry').locator('b')).toHaveText(['Cosine similarity and semantic search', 'Equipment budget'])
    await q.fill('preferences') // a tag only
    await expect(page.getByTestId('wiki-entry').locator('b')).toHaveText(['Writing preferences'])
    await q.fill('base64') // inside the embedded SVG of "Cosine similarity…"
    await expect(page.getByTestId('wiki-entry')).toHaveCount(0)
    await expect(page.getByTestId('wiki-no-results')).toHaveText("No entry contains “base64”.")
    await expect(clear).toBeVisible()
    await expect(clear).toHaveAttribute('aria-label', 'Clear the search')
    await clear.click()
    await expect(q).toHaveValue('')
    await expect(q).toBeFocused()
    await expect(page.getByTestId('wiki-entry')).toHaveCount(6)
  })

  test('an empty wiki says who fills it', async ({ page, context }) => {
    await openWiki(page, context, { wiki: [] })
    await expect(page.getByTestId('wiki-no-results')).toHaveText('No entries here. The assistant will add some as you talk, and you can add your own.')
  })
})

test.describe('W1 style vs mockup', () => {
  type L = ReturnType<Page['locator']>
  async function collect(fn: (cmp: (a: L, m: L, name: string, props?: string[]) => Promise<void>) => Promise<void>) {
    const diffs: string[] = []
    await fn(async (a, m, name, props) => { for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`) })
    return diffs
  }
  for (const size of [DESKTOP, MOBILE]) {
    const tag = size === DESKTOP ? 'desktop' : 'phone'
    test(`${tag}: the header, the tools and the rows match the mockup`, async ({ page, context }) => {
      await openWiki(page, context, { size })
      const mock = await openMockup(context, 'wiki.html', size)
      await blurBoth(page, mock)
      const diffs = await collect(async (cmp) => {
        await cmp(page.locator('.w-head'), mock.locator('.w-head'), 'header', [...BOX, 'height'])
        await cmp(page.locator('.w-head h1'), mock.locator('.w-head h1'), 'title', DEFAULT)
        await cmp(page.getByTestId('wiki-scope'), mock.locator('#where'), 'scope', DEFAULT)
        await cmp(page.getByTestId('wiki-new'), mock.locator('#btnAdd'), 'new entry', [...DEFAULT, 'min-height'])
        await cmp(page.getByTestId('wiki-new').locator('svg'), mock.locator('#btnAdd svg'), 'new entry icon', SIZE)
        await cmp(page.getByTestId('wiki-list'), mock.locator('.w-list'), 'list column', [...BOX, 'width'])
        await cmp(page.locator('.w-tools'), mock.locator('.w-tools'), 'tools', BOX)
        await cmp(page.getByTestId('wiki-search'), mock.locator('#q'), 'search field', [...DEFAULT, 'min-height'])
        await cmp(page.locator('.w-tools .find > svg'), mock.locator('.w-tools .find > svg'), 'search icon', [...SIZE, 'color', 'left'])
        await cmp(page.getByTestId('wiki-filter').getByRole('radio').first(), mock.locator('#filt button').first(), 'filter button', [...DEFAULT, 'min-height'])
        const a = page.getByTestId('wiki-entry').nth(1), m = mock.locator('.we').nth(1)
        await cmp(a, m, 'row', BOX)
        await cmp(a.locator('.wi-ico'), m.locator('.wi-ico'), 'row icon', [...BOX, ...SIZE])
        await cmp(a.locator('b'), m.locator('b'), 'row title', DEFAULT)
        await cmp(a.locator('.sn'), m.locator('.sn'), 'row text', DEFAULT)
        await cmp(a.locator('.mt2'), m.locator('.mt2'), 'row meta', DEFAULT)
      })
      expect(diffs, 'computed styles that differ from the mockup').toEqual([])
    })
  }
})

// Wiki.html renderDoc() (read mode), askDel(), exportMd(); on a
// desktop the first entry of the list is open from the start.
test.describe('W2 reading an entry', () => {
  test('a desktop opens on the first entry: title, project and author, tags, the body', async ({ page, context }) => {
    await openWiki(page, context)
    await expect(page.getByTestId('wiki-entry').first()).toHaveAttribute('aria-current', 'true')
    const doc = page.getByTestId('wiki-doc')
    await expect(doc.locator('.d-title')).toHaveText('Cosine similarity and semantic search')
    await expect(doc.locator('.d-meta > span')).toHaveText(['Studio Meridian', 'Modified 3 h ago by the assistant'])
    await expect(doc.locator('.d-meta .wi-ico')).toHaveCount(1)
    await expect(doc.locator('.tags')).toHaveAttribute('aria-label', 'Tags')
    await expect(doc.locator('.tags li')).toHaveText(['search', 'embeddings'])
    await expect(doc.locator('.d-body .markdown h2').first()).toHaveText('Definition')
    // Another row: its own entry, no tags list when it has none.
    await page.getByTestId('wiki-entry').filter({ hasText: 'Home equipment' }).click()
    await expect(doc.locator('.d-title')).toHaveText('Home equipment')
    await expect(doc.locator('.d-meta > span').first()).toHaveText('Clea')
    await expect(doc.locator('.tags')).toHaveCount(0)
  })

  test('the bar: "Edit" and "…" with Revisions (count), Export as .md, Delete', async ({ page, context }) => {
    await openWiki(page, context)
    await expect(page.getByTestId('wiki-edit')).toHaveText('Edit')
    await expect(page.getByTestId('wiki-edit').locator('svg')).toHaveCount(1)
    const more = page.getByTestId('wiki-more')
    await expect(more).toHaveAttribute('aria-label', 'More actions')
    await more.click()
    const items = page.getByRole('menuitem')
    await expect(items).toHaveText([/^Revisions\s*2 versions$/, 'Export as .md', 'Delete'])
    await page.keyboard.press('Escape')
    await page.getByTestId('wiki-entry').filter({ hasText: 'Vasseur bookshop' }).click()
    await more.click()
    await expect(items.first()).toHaveText(/^Revisions\s*None yet$/)
  })

  test('export: a .md file named after the title, and the toast', async ({ page, context }) => {
    await openWiki(page, context)
    await page.getByTestId('wiki-entry').filter({ hasText: 'Rates and conditions' }).click()
    await page.getByTestId('wiki-more').click()
    const dl = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'Export as .md' }).click()
    expect((await dl).suggestedFilename()).toBe('Rates-and-conditions.md')
    await expect(page.getByTestId('toast')).toHaveText('Entry exported')
  })

  test('deleting a Clea entry says every project loses it; then the first entry shows', async ({ page, context }) => {
    await openWiki(page, context)
    await page.getByTestId('wiki-entry').filter({ hasText: 'Writing preferences' }).click()
    await page.getByTestId('wiki-more').click()
    await page.getByRole('menuitem', { name: 'Delete' }).click()
    const modal = page.getByTestId('wiki-delete-modal')
    await expect(modal.locator('h3, h2').first()).toHaveText('Delete this entry?')
    await expect(modal).toContainText('"Writing preferences" and its revisions will be deleted for good. It belongs to Clea: all your projects will lose it. The assistant will no longer be able to use it.')
    await expect(modal.locator('b')).toHaveText('all your projects')
    await expect(page.getByTestId('modal-confirm')).toHaveText('Delete')
    await page.getByTestId('modal-confirm').click()
    await expect(page.getByTestId('toast')).toHaveText('Entry deleted')
    await expect(page.getByTestId('wiki-entry')).toHaveCount(5)
    await expect(page.getByTestId('wiki-doc').locator('.d-title')).toHaveText('Cosine similarity and semantic search')
    // A project entry: no Clea sentence.
    await page.getByTestId('wiki-entry').filter({ hasText: 'Vasseur bookshop' }).click()
    await page.getByTestId('wiki-more').click()
    await page.getByRole('menuitem', { name: 'Delete' }).click()
    await expect(page.getByTestId('wiki-delete-modal')).not.toContainText('Clea')
  })

  test('nothing to show: "Choose an entry, or create one."', async ({ page, context }) => {
    await openWiki(page, context, { wiki: [] })
    await expect(page.getByTestId('wiki-doc')).toHaveText('Choose an entry, or create one.')
  })
})

test.describe('W2 style vs mockup', () => {
  test('desktop: the doc bar, the title, the meta line, the tags, the body', async ({ page, context }) => {
    await openWiki(page, context)
    const mock = await openMockup(context, 'wiki.html', DESKTOP)
    await blurBoth(page, mock)
    const diffs: string[] = []
    const cmp = async (a: ReturnType<Page['locator']>, m: ReturnType<Page['locator']>, name: string, props?: string[]) => {
      for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
    }
    const doc = page.getByTestId('wiki-doc')
    await cmp(doc, mock.locator('#doc'), 'doc pane', BOX)
    await cmp(doc.locator('.d-bar'), mock.locator('.d-bar'), 'doc bar', [...BOX, 'min-height'])
    await cmp(page.getByTestId('wiki-edit'), mock.locator('#btnEdit'), 'edit button', [...DEFAULT, 'min-height'])
    await cmp(page.getByTestId('wiki-edit').locator('svg'), mock.locator('#btnEdit svg'), 'edit icon', SIZE)
    await cmp(page.getByTestId('wiki-more'), mock.locator('#btnMore'), 'more button', [...BOX, ...SIZE])
    await cmp(doc.locator('.d-scroll'), mock.locator('.d-scroll'), 'scroll', BOX)
    await cmp(doc.locator('.d-in'), mock.locator('.d-in'), 'article', [...BOX, 'max-width'])
    await cmp(doc.locator('.d-title'), mock.locator('.d-title'), 'title', DEFAULT)
    await cmp(doc.locator('.d-meta'), mock.locator('.d-meta'), 'meta', DEFAULT)
    await cmp(doc.locator('.d-meta .wi-ico'), mock.locator('.d-meta .wi-ico'), 'meta icon', SIZE)
    await cmp(doc.locator('.tags li'), mock.locator('.tags li'), 'tag', DEFAULT)
    await cmp(doc.locator('.d-body'), mock.locator('.d-body'), 'body', BOX)
    await cmp(doc.locator('.d-body .markdown'), mock.locator('.d-body .markdown'), 'markdown', DEFAULT)
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  })
})

// Wiki.html startEdit(), renderEdit(), save(), guard(): the
// editor, a new entry created on Save only, embedded images shortened
// while editing and put back byte for byte, the one guard.
test.describe('W3 editing', () => {
  /** The stored row of an entry, read from IndexedDB. */
  const stored = (page: Page, id: string) => page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((ok, ko) => { const o = indexedDB.open('clea'); o.onsuccess = () => ok(o.result); o.onerror = () => ko(o.error) })
    const row = await new Promise<{ title: string; content: string; namespace: string } | undefined>((ok) => {
      const r = db.transaction('wiki').objectStore('wiki').get(id); r.onsuccess = () => ok(r.result)
    })
    db.close()
    return row
  }, id)
  const rows = (page: Page) => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((ok, ko) => { const o = indexedDB.open('clea'); o.onsuccess = () => ok(o.result); o.onerror = () => ko(o.error) })
    const all = await new Promise<Array<{ title: string; namespace: string }>>((ok) => {
      const r = db.transaction('wiki').objectStore('wiki').getAll(); r.onsuccess = () => ok(r.result)
    })
    db.close()
    return all.map((e) => `${e.namespace}:${e.title}`).sort()
  })

  test('the editor: its bar, title, Write / Preview, the foot that knows when something changed', async ({ page, context }) => {
    await openWiki(page, context)
    await page.getByTestId('wiki-entry').filter({ hasText: 'Rates and conditions' }).click()
    await page.getByTestId('wiki-edit').click()
    const doc = page.getByTestId('wiki-doc')
    await expect(doc.locator('.d-bar b')).toHaveText('Edit the entry')
    await expect(page.getByTestId('wiki-title-input')).toHaveValue('Rates and conditions')
    await expect(page.getByTestId('wiki-title-input')).toHaveAttribute('placeholder', 'Title')
    const mode = page.getByTestId('wiki-mode')
    await expect(mode.getByRole('radio')).toHaveText(['Write', 'Preview'])
    await expect(page.getByTestId('wiki-save-in')).toHaveCount(0) // an existing entry stays where it is
    const save = page.getByTestId('wiki-save')
    await expect(save).toHaveText('Save')
    await expect(page.getByTestId('wiki-cancel')).toHaveText('Cancel')
    await expect(save).toBeDisabled()
    await expect(page.getByTestId('wiki-status')).toHaveText('')
    await page.getByTestId('wiki-content-input').fill('Deposit of **50%**.')
    await expect(page.getByTestId('wiki-status')).toHaveText('Unsaved changes')
    await expect(save).toBeEnabled()
    await mode.getByRole('radio', { name: 'Preview' }).click()
    await expect(page.getByTestId('wiki-content-input')).toBeHidden()
    await expect(doc.locator('.markdown strong')).toHaveText('50%')
    await mode.getByRole('radio', { name: 'Write' }).click()
    await page.getByTestId('wiki-title-input').fill('')
    await save.click()
    await expect(doc.getByRole('alert')).toHaveText('Give the entry a title.')
    await expect(page.getByTestId('wiki-title-input')).toHaveAttribute('aria-invalid', 'true')
    await page.getByTestId('wiki-title-input').fill('Rates')
    await save.click()
    await expect(page.getByTestId('toast')).toHaveText('Entry saved')
    await expect(doc.locator('.d-title')).toHaveText('Rates')
    expect((await stored(page, 'w-e2'))?.content).toBe('Deposit of **50%**.')
  })

  test('a new entry exists only once saved, in this project or in Clea', async ({ page, context }) => {
    await openWiki(page, context)
    const before = await rows(page)
    await page.getByTestId('wiki-new').click()
    await expect(page.getByTestId('wiki-doc').locator('.d-bar b')).toHaveText('New entry')
    await expect(page.getByTestId('wiki-title-input')).toBeFocused()
    expect(await rows(page)).toEqual(before) // nothing created yet
    // Cancel with nothing typed: still nothing.
    await page.getByTestId('wiki-cancel').click()
    expect(await rows(page)).toEqual(before)
    await page.getByTestId('wiki-new').click()
    const where = page.getByTestId('wiki-save-in')
    await expect(where.getByRole('radio')).toHaveText(['This project', 'Clea'])
    await expect(where.getByRole('radio', { name: 'This project' })).toHaveAttribute('aria-checked', 'true')
    await where.getByRole('radio', { name: 'Clea' }).click()
    await page.getByTestId('wiki-title-input').fill('Spoken languages')
    await page.getByTestId('wiki-content-input').fill('French, English.')
    await page.getByTestId('wiki-save').click()
    await expect(page.getByTestId('toast')).toHaveText('Entry saved')
    expect(await rows(page)).toEqual([...before, 'root:Spoken languages'].sort())
    await expect(page.getByTestId('wiki-doc').locator('.d-title')).toHaveText('Spoken languages')
    await expect(page.getByTestId('wiki-entry').filter({ hasText: 'Spoken languages' })).toHaveAttribute('aria-current', 'true')
  })

  test('in Clea a new entry has no "where" choice', async ({ page, context }) => {
    await openWiki(page, context, { active: 'root' })
    await page.getByTestId('wiki-new').click()
    await expect(page.getByTestId('wiki-title-input')).toBeVisible()
    await expect(page.getByTestId('wiki-save-in')).toHaveCount(0)
  })

  test('an embedded image is shortened while editing and comes back byte for byte', async ({ page, context }) => {
    await openWiki(page, context)
    const original = (await stored(page, 'w-e1'))!.content
    const data = /\((data:image\/[^\s)]+)/.exec(original)![1]
    await page.getByTestId('wiki-edit').click() // the first entry, "Cosine similarity…", holds the image
    const ta = page.getByTestId('wiki-content-input')
    // A long entry opens at its top: the title in view, the caret at the start.
    await expect(ta).toBeFocused()
    await expect(page.getByTestId('wiki-title-input')).toBeInViewport()
    expect(await ta.evaluate((e: HTMLTextAreaElement) => e.selectionStart)).toBe(0)
    const text = await ta.inputValue()
    expect(text).not.toContain('data:image')
    expect(text).toContain('(embedded-image-1 "The')
    // The preview shows the real image.
    await page.getByTestId('wiki-mode').getByRole('radio', { name: 'Preview' }).click()
    await expect(page.getByTestId('wiki-doc').locator('.markdown img').first()).toHaveAttribute('src', data)
    await page.getByTestId('wiki-mode').getByRole('radio', { name: 'Write' }).click()
    await ta.fill(text + '\n\nOne more line.')
    await page.getByTestId('wiki-save').click()
    await expect(page.getByTestId('toast')).toHaveText('Entry saved')
    expect((await stored(page, 'w-e1'))!.content).toBe(original + '\n\nOne more line.')
  })

  test('the guard: Continue stays in the editor, Discard leaves, Save saves then leaves', async ({ page, context }) => {
    await openWiki(page, context)
    await page.getByTestId('wiki-entry').filter({ hasText: 'Rates and conditions' }).click()
    await page.getByTestId('wiki-edit').click()
    await page.getByTestId('wiki-content-input').fill('Draft of the rates')
    await page.getByTestId('wiki-entry').filter({ hasText: 'Vasseur bookshop' }).click()
    const modal = page.getByTestId('wiki-unsaved-modal')
    await expect(modal.locator('h3, h2').first()).toHaveText('Save your changes?')
    await expect(modal).toContainText('"Rates and conditions" has changed.')
    await expect(modal.getByRole('button')).toHaveText(['Continue', 'Discard', 'Save'])
    // Continue: back in the editor, the draft as it was.
    await modal.getByRole('button', { name: 'Continue' }).click()
    await expect(modal).toBeHidden()
    await expect(page.getByTestId('wiki-content-input')).toHaveValue('Draft of the rates')
    await expect(page.getByTestId('wiki-entry').filter({ hasText: 'Rates and conditions' })).toHaveAttribute('aria-current', 'true')
    // Discard: Vasseur opens, Rates unchanged.
    await page.getByTestId('wiki-entry').filter({ hasText: 'Vasseur bookshop' }).click()
    await modal.getByRole('button', { name: 'Discard' }).click()
    await expect(page.getByTestId('wiki-doc').locator('.d-title')).toHaveText('Vasseur bookshop')
    expect((await stored(page, 'w-e2'))?.content).toContain('**30%** deposit')
    // Save: written to Rates, then Vasseur opens untouched.
    await page.getByTestId('wiki-entry').filter({ hasText: 'Rates and conditions' }).click()
    await page.getByTestId('wiki-edit').click()
    await page.getByTestId('wiki-content-input').fill('Rates revised')
    await page.getByTestId('wiki-entry').filter({ hasText: 'Vasseur bookshop' }).click()
    await modal.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByTestId('wiki-doc').locator('.d-title')).toHaveText('Vasseur bookshop')
    expect((await stored(page, 'w-e2'))?.content).toBe('Rates revised')
    expect((await stored(page, 'w-e4'))?.content).toContain('Client since 2024')
  })
})

test.describe('W3 style vs mockup', () => {
  for (const size of [DESKTOP, MOBILE]) {
    const tag = size === DESKTOP ? 'desktop' : 'phone'
    test(`${tag}: the editor matches the mockup`, async ({ page, context }) => {
      await openWiki(page, context, { size })
      const mock = await openMockup(context, 'wiki.html', size)
      if (size === MOBILE) {
        await page.getByTestId('wiki-entry').first().click()
        await mock.locator('.we').first().click()
      }
      await page.getByTestId('wiki-edit').click()
      await mock.locator('#btnEdit').click()
      // Both put the focus in the textarea when the editor opens: wait for
      // it, then blur, then let the focus ring fade.
      await expect(page.getByTestId('wiki-content-input')).toBeFocused()
      await expect(mock.locator('#eText')).toBeFocused()
      await blurBoth(page, mock)
      await settle(page)
      await settle(mock)
      const diffs: string[] = []
      const cmp = async (a: ReturnType<Page['locator']>, m: ReturnType<Page['locator']>, name: string, props?: string[]) => {
        for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
      }
      const doc = page.getByTestId('wiki-doc')
      await cmp(doc.locator('.d-bar'), mock.locator('.d-bar'), 'bar', [...BOX, 'min-height'])
      await cmp(doc.locator('.d-bar b'), mock.locator('.d-bar b'), 'bar title', DEFAULT)
      await cmp(page.getByTestId('wiki-title-input'), mock.locator('#eTitle'), 'title field', DEFAULT)
      await cmp(doc.locator('.e-row'), mock.locator('.e-row'), 'mode row', BOX)
      await cmp(page.getByTestId('wiki-mode').getByRole('radio').first(), mock.locator('#eTab button').first(), 'mode button', [...DEFAULT, 'min-height'])
      await cmp(page.getByTestId('wiki-content-input'), mock.locator('#eText'), 'textarea', [...DEFAULT, 'min-height'])
      await cmp(doc.locator('.gs-foot'), mock.locator('#doc .gs-foot'), 'foot', BOX)
      await cmp(page.getByTestId('wiki-save'), mock.locator('#eSave'), 'save', [...DEFAULT, 'min-height'])
      await cmp(page.getByTestId('wiki-cancel'), mock.locator('#eCancel'), 'cancel', [...DEFAULT, 'min-height'])
      expect(diffs, 'computed styles that differ from the mockup').toEqual([])
    })
  }
})

// Wiki.html revisions() (the sheet), renderDoc() with `rev` (a
// version read in full, its banner), #btnRestore.
test.describe('W4 revisions', () => {
  const openRevisions = async (p: Page, entry?: string) => {
    if (entry) await p.getByTestId('wiki-entry').filter({ hasText: entry }).click()
    await p.getByTestId('wiki-more').click()
    await p.getByTestId('wiki-revisions').click()
  }
  const mockRevisions = async (m: Page) => {
    await m.click('#btnMore')
    await m.getByRole('menuitem', { name: /Revisions/ }).click()
  }

  test('the sheet lists the versions newest first, as the mockup', async ({ page, context }) => {
    await openWiki(page, context)
    await openRevisions(page)
    const sheet = page.getByTestId('wiki-revisions-modal')
    await expect(sheet.locator('h3, h2').first()).toHaveText('Revisions')
    await expect(sheet).toContainText('The last ten versions are kept.')
    const mock = await openMockup(context, 'wiki.html', DESKTOP)
    await mockRevisions(mock)
    const text = (l: ReturnType<Page['locator']>) => l.evaluateAll((els) => els.map((e) => e.textContent?.replace(/\s+/g, ' ').trim()))
    // Wait for the rows first: evaluateAll reads once, without retrying.
    await expect(sheet.getByTestId('wiki-revision')).toHaveCount(2)
    expect(await text(sheet.getByTestId('wiki-revision'))).toEqual(await text(mock.locator('.sheet .rev .mi')))
  })

  test('no version yet: the sheet says so, "Close" closes it', async ({ page, context }) => {
    await openWiki(page, context)
    await openRevisions(page, 'Vasseur bookshop')
    const sheet = page.getByTestId('wiki-revisions-modal')
    await expect(sheet).toContainText('Each change will keep the previous version here.')
    await expect(sheet.getByTestId('wiki-revision')).toHaveCount(0)
    await sheet.getByRole('button', { name: 'Close' }).click()
    await expect(sheet).toBeHidden()
  })

  test('a version is read in full, under its banner; "Back to the current one" comes back', async ({ page, context }) => {
    await openWiki(page, context)
    await openRevisions(page)
    await page.getByTestId('wiki-revision').first().click()
    await expect(page.getByTestId('wiki-revisions-modal')).toBeHidden()
    const doc = page.getByTestId('wiki-doc')
    const mock = await openMockup(context, 'wiki.html', DESKTOP)
    await mockRevisions(mock)
    await mock.locator('.sheet .rev .mi').first().click()
    await expect(doc.locator('.banner p')).toHaveText((await mock.locator('.banner p').textContent())!)
    await expect(doc.locator('.banner button')).toHaveText(['Back to the current one', 'Restore'])
    await expect(doc.locator('.d-title')).toHaveText('Cosine similarity')
    await expect(doc.locator('.d-body')).toContainText('To complete: code and models.')
    await expect(doc.locator('.d-body .mth').first()).toBeVisible() // the formula, rendered: read in full
    await expect(page.getByTestId('wiki-edit')).toHaveCount(0)
    await expect(page.getByTestId('wiki-more')).toHaveCount(0)
    await expect(doc.locator('.tags')).toHaveCount(0)
    await expect(doc.locator('.d-meta > span')).toHaveCount(1)
    await doc.locator('.banner').getByRole('button', { name: 'Back to the current one' }).click()
    await expect(doc.locator('.banner')).toHaveCount(0)
    await expect(doc.locator('.d-title')).toHaveText('Cosine similarity and semantic search')
  })

  test('restoring keeps the current version as a revision', async ({ page, context }) => {
    await openWiki(page, context)
    await openRevisions(page)
    await page.getByTestId('wiki-revision').first().click()
    await page.getByTestId('wiki-doc').locator('.banner').getByRole('button', { name: 'Restore' }).click()
    await expect(page.getByTestId('toast')).toHaveText('Version restored')
    const doc = page.getByTestId('wiki-doc')
    await expect(doc.locator('.banner')).toHaveCount(0)
    await expect(doc.locator('.d-title')).toHaveText('Cosine similarity')
    await expect(doc.locator('.d-meta > span').last()).toHaveText('Modified just now by you')
    await openRevisions(page)
    const rows = page.getByTestId('wiki-revisions-modal').getByTestId('wiki-revision')
    await expect(rows).toHaveCount(3)
    await expect(rows.first()).toContainText('Cosine similarity and semantic search')
  })
})

test.describe('W4 style vs mockup', () => {
  for (const size of [DESKTOP, MOBILE]) {
    const tag = size === DESKTOP ? 'desktop' : 'phone'
    test(`${tag}: the revision rows and the banner match the mockup`, async ({ page, context }) => {
      await openWiki(page, context, { size })
      const mock = await openMockup(context, 'wiki.html', size)
      if (size === MOBILE) {
        await page.getByTestId('wiki-entry').first().click()
        await mock.locator('.we').first().click()
      }
      await page.getByTestId('wiki-more').click()
      await page.getByTestId('wiki-revisions').click()
      await mock.click('#btnMore')
      await mock.locator('.mi', { hasText: 'Revisions' }).click()
      // On a phone the sheet opens under the pointer: the first row would
      // be compared in its hover state.
      await page.mouse.move(0, 0)
      await mock.mouse.move(0, 0)
      await blurBoth(page, mock)
      const diffs: string[] = []
      const cmp = async (a: ReturnType<Page['locator']>, m: ReturnType<Page['locator']>, name: string, props?: string[]) => {
        for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
      }
      const row = page.getByTestId('wiki-revision').first(), mrow = mock.locator('.sheet .rev .mi').first()
      await cmp(row, mrow, 'revision row', [...DEFAULT, 'min-height'])
      await cmp(row.locator('small'), mrow.locator('small'), 'revision date', DEFAULT)
      await row.click()
      await mrow.click()
      await page.mouse.move(0, 0)
      await mock.mouse.move(0, 0)
      const doc = page.getByTestId('wiki-doc')
      await cmp(doc.locator('.banner'), mock.locator('.banner'), 'banner', DEFAULT)
      await cmp(doc.locator('.banner .btn').first(), mock.locator('.banner .btn').first(), 'back button', [...DEFAULT, 'min-height'])
      await cmp(doc.locator('.banner .btn.cta'), mock.locator('.banner .btn.cta'), 'restore button', [...DEFAULT, 'min-height'])
      expect(diffs, 'computed styles that differ from the mockup').toEqual([])
    })
  }
})

// Wiki.html under 720px: `.w-cols.doc` (the list, then the entry
// alone), `.main.doc-open .w-head { display: none }`, enter() / goBack() /
// the popstate handler (phone Back goes back one level).
test.describe('W5 phone', () => {
  const back = async (page: Page) => { await page.goBack(); await settle(page) }
  const listShown = async (page: Page) => {
    await expect(page.getByTestId('wiki-list')).toBeVisible()
    await expect(page.getByTestId('wiki-doc')).toBeHidden()
    await expect(page.locator('.w-head')).toBeVisible()
  }

  test('the list alone, then the entry alone without the header; Back returns to the list', async ({ page, context }) => {
    await openWiki(page, context, { size: MOBILE })
    await listShown(page)
    await page.getByTestId('wiki-entry').filter({ hasText: 'Rates and conditions' }).click()
    await expect(page.getByTestId('wiki-doc')).toBeVisible()
    await expect(page.getByTestId('wiki-list')).toBeHidden()
    await expect(page.locator('.w-head')).toBeHidden()
    await expect(page.getByTestId('wiki-doc-back')).toBeVisible()
    await settle(page)
    await back(page)
    await listShown(page)
    await expect(page.getByTestId('wiki')).toBeVisible() // still in the wiki
    // The bar's back button does the same.
    await page.getByTestId('wiki-entry').filter({ hasText: 'Rates and conditions' }).click()
    await page.getByTestId('wiki-doc-back').click()
    await listShown(page)
  })

  test('Back from a version read goes to the entry, then to the list', async ({ page, context }) => {
    await openWiki(page, context, { size: MOBILE })
    await page.getByTestId('wiki-entry').first().click()
    await page.getByTestId('wiki-more').click()
    await page.getByTestId('wiki-revisions').click()
    await page.getByTestId('wiki-revision').first().click()
    const doc = page.getByTestId('wiki-doc')
    await expect(doc.locator('.banner')).toBeVisible()
    await settle(page)
    await back(page)
    await expect(doc.locator('.banner')).toHaveCount(0)
    await expect(doc.locator('.d-title')).toHaveText('Cosine similarity and semantic search')
    await back(page)
    await listShown(page)
  })

  // Seen on Firefox Android: chat → wiki → entry → "…" → Revisions → a
  // version, then Back ×3 sometimes left the app instead of returning to
  // the conversation. Every layer must own exactly one history entry.
  test('Back ×3 from a version comes back to the open conversation', async ({ page, context }) => {
    await openWiki(page, context, { size: MOBILE })
    await page.getByTestId('wiki-entry').first().click()
    await page.getByTestId('wiki-more').click()
    await page.getByTestId('wiki-revisions').click()
    await page.getByTestId('wiki-revision').first().click()
    await expect(page.getByTestId('wiki-doc').locator('.banner')).toBeVisible()
    await settle(page)
    await back(page)
    await back(page)
    await listShown(page)
    await back(page)
    await expect(page.getByTestId('wiki')).toHaveCount(0)
    await expect(page.getByTestId('composer-input')).toBeVisible()
    expect(await page.evaluate(() => location.href)).toContain('127.0.0.1')
  })

  test('Back from a changed draft asks first; Continue keeps the editor, Discard shows the entry', async ({ page, context }) => {
    await openWiki(page, context, { size: MOBILE })
    await page.getByTestId('wiki-entry').filter({ hasText: 'Rates and conditions' }).click()
    await page.getByTestId('wiki-edit').click()
    await page.getByTestId('wiki-content-input').fill('Draft')
    await settle(page)
    await back(page)
    const modal = page.getByTestId('wiki-unsaved-modal')
    await expect(modal).toBeVisible()
    await modal.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByTestId('wiki-content-input')).toHaveValue('Draft')
    await settle(page)
    await back(page)
    await modal.getByRole('button', { name: 'Discard' }).click()
    await expect(page.getByTestId('wiki-content-input')).toHaveCount(0)
    await expect(page.getByTestId('wiki-doc').locator('.d-title')).toHaveText('Rates and conditions')
    await settle(page)
    await back(page)
    await listShown(page)
  })

  test('a new entry left unchanged by Back returns to the list', async ({ page, context }) => {
    await openWiki(page, context, { size: MOBILE })
    await page.getByTestId('wiki-new').click()
    await expect(page.getByTestId('wiki-title-input')).toBeVisible()
    await expect(page.locator('.w-head')).toBeHidden()
    await settle(page)
    await back(page)
    await listShown(page)
  })
})

test.describe('W5 style vs mockup', () => {
  test('phone: the entry bar and the article match the mockup', async ({ page, context }) => {
    await openWiki(page, context, { size: MOBILE })
    const mock = await openMockup(context, 'wiki.html', MOBILE)
    await page.getByTestId('wiki-entry').first().click()
    await mock.locator('.we').first().click()
    await page.mouse.move(0, 0)
    await mock.mouse.move(0, 0)
    await blurBoth(page, mock)
    const diffs: string[] = []
    const cmp = async (a: ReturnType<Page['locator']>, m: ReturnType<Page['locator']>, name: string, props?: string[]) => {
      for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
    }
    const doc = page.getByTestId('wiki-doc')
    await cmp(doc.locator('.d-bar'), mock.locator('.d-bar'), 'bar', [...BOX, 'min-height'])
    await cmp(page.getByTestId('wiki-doc-back'), mock.locator('[data-back]'), 'back button', [...BOX, ...SIZE])
    await cmp(page.getByTestId('wiki-edit'), mock.locator('#btnEdit'), 'edit button', [...DEFAULT, 'min-height'])
    await cmp(doc.locator('.d-scroll'), mock.locator('.d-scroll'), 'scroll', BOX)
    await cmp(doc.locator('.d-in'), mock.locator('.d-in'), 'article', BOX)
    await cmp(doc.locator('.d-title'), mock.locator('.d-title'), 'title', DEFAULT)
    await cmp(doc.locator('.d-body .markdown'), mock.locator('.d-body .markdown'), 'markdown', DEFAULT)
    const top = async (p: Page, sel: string) => Math.round((await p.locator(sel).first().boundingBox())!.y)
    expect(await top(page, '[data-testid="wiki-doc"] .d-bar'), 'the bar sits at the top of the screen').toBe(await top(mock, '.d-bar'))
    expect(diffs, 'computed styles that differ from the mockup').toEqual([])
  })
})

// Wiki.html .w-head #btnTheme / setTheme(): the wiki header covers
// the chat's topbar, so it carries the theme button too.
test.describe('W6 theme button', () => {
  for (const size of [DESKTOP, MOBILE]) {
    const tag = size === DESKTOP ? 'desktop' : 'phone'
    test(`${tag}: the wiki header switches the theme, the chat keeps it`, async ({ page, context }) => {
      await openWiki(page, context, { size })
      const btn = page.locator('.w-head').getByTestId('wiki-theme')
      await expect(btn).toBeVisible()
      await expect(btn).toHaveAttribute('aria-label', 'Toggle theme')
      // Placed as the mockup: after the spacer, before "New entry".
      const order = await page.locator('.w-head').evaluate((h) => [...h.children].map((c) => (c as HTMLElement).dataset.testid ?? c.className))
      expect(order.indexOf('wiki-theme')).toBeGreaterThan(order.indexOf('sp'))
      expect(order.indexOf('wiki-theme')).toBe(order.indexOf('wiki-new') - 1)
      const theme = () => page.evaluate(() => document.documentElement.dataset.theme)
      expect(await theme()).toBe('day')
      const moon = await btn.locator('svg').innerHTML()
      await btn.click()
      expect(await theme()).toBe('night')
      await expect.poll(() => btn.locator('svg').innerHTML()).not.toBe(moon) // the sun now
      const sun = await btn.locator('svg').innerHTML()
      await page.getByTestId('wiki-back').click()
      await expect(page.getByTestId('theme-btn')).toBeVisible()
      expect(await theme()).toBe('night')
      expect(await page.getByTestId('theme-btn').locator('svg').innerHTML(), 'the chat shows the same sun').toBe(sun)
      await reloadSettled(page) // the wiki's history entry is still being dropped
      await expect.poll(() => theme()).toBe('night') // persisted, as from the chat
      await page.getByTestId('open-wiki').click()
      await page.getByTestId('wiki-theme').click()
      expect(await theme()).toBe('day')
    })
  }
})

test.describe('W6 style vs mockup', () => {
  for (const size of [DESKTOP, MOBILE]) {
    const tag = size === DESKTOP ? 'desktop' : 'phone'
    test(`${tag}: the theme button matches the mockup`, async ({ page, context }) => {
      await openWiki(page, context, { size })
      const mock = await openMockup(context, 'wiki.html', size)
      await blurBoth(page, mock)
      const diffs: string[] = []
      const cmp = async (a: ReturnType<Page['locator']>, m: ReturnType<Page['locator']>, name: string, props?: string[]) => {
        for (const d of await styleDiff(a.first(), m.first(), props)) diffs.push(`${name} — ${d}`)
      }
      await cmp(page.getByTestId('wiki-theme'), mock.locator('#btnTheme'), 'theme button', [...BOX, ...SIZE, 'color'])
      await cmp(page.getByTestId('wiki-theme').locator('svg'), mock.locator('#btnTheme svg'), 'theme icon', SIZE)
      await cmp(page.locator('.w-head'), mock.locator('.w-head'), 'header', [...BOX, 'height'])
      const box = async (p: Page, sel: string) => { const b = (await p.locator(sel).first().boundingBox())!; return [Math.round(b.x), Math.round(b.y)] }
      expect(await box(page, '[data-testid="wiki-theme"]'), 'same place as the mockup').toEqual(await box(mock, '#btnTheme'))
      expect(diffs, 'computed styles that differ from the mockup').toEqual([])
    })
  }
})
