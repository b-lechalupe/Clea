// Seeds the app's IndexedDB with the demo data of the design mockups
// (e2e/mockups/bars.html), so a screen can be compared with its mockup, or
// measured, without clicking through the first launch.
//
// Used by e2e/specs/ui-bars-layout.spec.ts. No import from the app on
// purpose: Node loads this file directly.
import type { Page } from '@playwright/test'
import { settle } from './settle.ts'

/** Clea + `n` projects (max 8). Five or more show "All projects".
 *  `question` / `answer` (+ `reasoning`): the first exchange of c1 ("Prepare the Tuesday
 *  meeting"), for screens that show a rich answer (the chat reader). */
export async function seedApp(
  page: Page,
  url: string,
  stubPort: number,
  opts: {
    projects?: number
    active?: 'root' | 'meridian'
    question?: string
    answer?: string
    reasoning?: string
    /** c1's answer: stored tool marks (legacy rows have only label + at). */
    toolActivity?: Array<Record<string, unknown>>
    /** Wiki entries to store (namespace: a project id or 'root'). */
    wiki?: Array<{
      id: string; namespace: string; title: string; content: string
      /** Defaults: 'user', no tags, modified a day ago. */
      source?: 'user' | 'assistant'; tags?: string[]; hoursAgo?: number
      /** Stored revisions (oldest first, as updateWikiEntry writes them). */
      revisions?: Array<{ title: string; content: string; hoursAgo: number }>
    }>
    /** c1 is compacted through its answer, with this checkpoint (Sync V2:
     *  one checkpoint keyed by its anchor, the chip at the anchor). */
    checkpoint?: string
    /** Extra fields of the stored settings (kv 'app'), e.g. webSearch. */
    settings?: Record<string, unknown>
  } = {},
): Promise<void> {
  // First load: the app creates its database and the root project.
  await page.goto(url)
  await page.getByTestId('settings-gate').waitFor()
  await page.evaluate(
    async ({ stubPort, n, question, answer, reasoning, toolActivity, wiki, checkpoint, settings }) => {
      const open = indexedDB.open('clea')
      const db = await new Promise<IDBDatabase>((ok, ko) => {
        open.onsuccess = () => ok(open.result)
        open.onerror = () => ko(open.error)
      })
      const day = 86_400_000
      const now = Date.now()
      const model = 'stub-chat-model'
      const names = [
        ['meridian', 'Studio Meridian'], ['redesign', 'Website redesign'], ['thesis', 'Thesis proofreading'],
        ['garden', 'Vegetable garden'], ['trip', 'Lisbon trip'], ['accounting', 'Accounting 2026'],
        ['english', 'English lessons'], ['bikes', 'Bike workshop'],
      ].slice(0, n)
      const convs: Array<[string, string, string, number]> = [
        ['c1', 'meridian', 'Prepare the Tuesday meeting', 0],
        ['c2', 'meridian', 'Quote for the Vasseur bookshop: short and detailed versions', 0],
        ['c3', 'meridian', 'Meridian thread summary', 1],
        ['c4', 'meridian', 'Invoice 0412 follow-up', 9],
        ['c7', 'root', 'Gift ideas', 0],
        ['c8', 'root', 'Plan the week', 1],
      ]
      const tx = db.transaction(['kv', 'projects', 'conversations', 'messages', 'wiki', 'wikiRevisions'], 'readwrite')
      tx.objectStore('kv').put({
        key: 'app',
        value: {
          endpointUrl: `http://127.0.0.1:${stubPort}`, apiKey: '', embeddingsUrl: '', chatModel: model,
          embeddingsModel: '', language: 'en', onboardingDone: true, skipDeleteConfirm: false, updatedAt: now,
          ...settings,
        },
      })
      tx.objectStore('projects').put({ id: 'root', name: 'Clea', systemPrompt: '', model, createdAt: now - 99 * day, updatedAt: now })
      names.forEach(([id, name], i) =>
        tx.objectStore('projects').put({ id, name, systemPrompt: '', model, createdAt: now - (90 - i) * day, updatedAt: now }))
      for (const [id, projectId, title, ago] of convs) {
        const at = now - ago * day - Number(id.slice(1)) * 1000
        tx.objectStore('conversations').put({ id, projectId, title, confidential: false, model, createdAt: at, updatedAt: at, ...(id === 'c1' && checkpoint ? { checkpoints: { 'c1-a': { text: checkpoint, atMid: 'c1-a' } } } : {}) })
        tx.objectStore('messages').add({ conversationId: id, role: 'user', content: (id === 'c1' && question) || 'Hello', mid: `${id}-u`, createdAt: at })
        tx.objectStore('messages').add({ conversationId: id, role: 'assistant', content: (id === 'c1' && answer) || 'Demo answer.', model, ...(id === 'c1' && reasoning ? { reasoning } : {}), ...(id === 'c1' && toolActivity.length ? { toolActivity } : {}), mid: `${id}-a`, createdAt: at + 1 })
      }
      for (const { revisions = [], hoursAgo = 24, source = 'user', tags = [], ...w } of wiki) {
        const at = now - hoursAgo * 3_600_000
        tx.objectStore('wiki').put({ ...w, tags, source, createdAt: at - 30 * day, updatedAt: at })
        revisions.forEach((r, i) => tx.objectStore('wikiRevisions').put({ id: `${w.id}-r${i}`, entryId: w.id, title: r.title, content: r.content, ts: now - r.hoursAgo * 3_600_000 }))
      }
      await new Promise<void>((ok, ko) => { tx.oncomplete = () => ok(); tx.onerror = () => ko(tx.error) })
      db.close()
    },
    { stubPort, n: opts.projects ?? 8, question: opts.question ?? '', answer: opts.answer ?? '', reasoning: opts.reasoning ?? '', toolActivity: opts.toolActivity ?? [], wiki: opts.wiki ?? [], checkpoint: opts.checkpoint ?? '', settings: opts.settings ?? {} },
  )
  await page.reload()
  await page.getByTestId('composer-input').waitFor()
  if (opts.active === 'root') return
  // Open "Prepare the Tuesday meeting" in Studio Meridian.
  await openSidebar(page)
  await page.getByTestId('project').filter({ hasText: 'Studio Meridian' }).click()
  await openSidebar(page)
  await page.getByTestId('conv-c1').click()
  await page.getByTestId('msg-assistant').first().waitFor()
  await settle(page)
}

/** On mobile the sidebar is closed by default; on desktop it is there. */
export async function openSidebar(page: Page): Promise<void> {
  const btn = page.getByTestId('menu-btn')
  if (await btn.isVisible()) {
    await btn.click()
    await settle(page)
  }
}
