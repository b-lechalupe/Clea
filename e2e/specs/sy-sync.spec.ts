// Sync batch.
//
// Edit-and-resend / regenerate deleted later messages, so every sync
// forked an "other device" copy. Closed by construction with conversation
// trees (Sync V2): nothing is deleted any more, no `msg:`
// tombstone exists — pinned in tests/store-tree.test.ts and
// m1-stale-seq.spec.ts; the tests that lived here were removed.
//
// A background sync rebuilt the open conversation and threw the
// reader elsewhere in it. After a sync, the open conversation keeps its
// scroll position: nothing is re-rendered when nothing changed, and a new
// message from the other device lands without moving the reader.
//
// The app modules are imported in the page (Vite dev server: same module
// instances as the running app, so the same Dexie db and Pinia stores).
import { test, expect, type Page } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

async function ask(page: Page, q: string): Promise<void> {
  await page.getByTestId('composer-input').fill(q)
  await page.getByTestId('composer-input').press('Enter')
  const last = page.getByTestId('msg-assistant').last()
  await expect(last).toHaveClass(/done/, { timeout: 15_000 })
}


const LONG = ('The peel is a matter of patience and of method. ').repeat(60).trim()

test('A background sync leaves the reader where they are', async ({ page }) => {
  const port = workerPort(8728)
  const s = await startStub(port, { REPLY_TEXT: LONG })
  try {
    await completeOnboarding(page, port)
    await ask(page, 'First question')
    await ask(page, 'Second question')
    await ask(page, 'Third question')

    // The reader scrolls up into the thread (a real wheel: user intent).
    const sc = page.locator('div.chat-scroll')
    await sc.hover()
    await page.mouse.wheel(0, -1500)
    await page.waitForTimeout(400)
    const top = await sc.evaluate((el) => el.scrollTop)
    expect(await sc.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeGreaterThan(500)
    // Mark a rendered message: a rebuild of the thread would drop the mark.
    await page.getByTestId('msg-user').first().evaluate((el) => { (el as unknown as { __kept: number }).__kept = 1 })

    // 1. A sync that changes nothing (the peer holds the same conversation).
    await page.evaluate(async () => {
      const { db } = await import('/src/lib/db.ts')
      const { applyV2 } = await import('/src/lib/sync/apply-v2.ts')
      const { useChatStore } = await import('/src/stores/chat.ts')
      const id = useChatStore().activeId!
      const conversations = [(await db.conversations.get(id))!]
      const messages = await db.messages.where('conversationId').equals(id).toArray()
      await applyV2({ projects: [], conversations, messages, wiki: [], wikiRevisions: [], tombstones: {} }, { now: Date.now() })
    })
    await page.waitForTimeout(600)
    expect(Math.abs((await sc.evaluate((el) => el.scrollTop)) - top)).toBeLessThanOrEqual(2)
    expect(await page.getByTestId('msg-user').first().evaluate((el) => (el as unknown as { __kept?: number }).__kept)).toBe(1)

    // 2. A sync that brings a new message from the other device, continuing
    //    the shown path.
    await page.evaluate(async () => {
      const { db } = await import('/src/lib/db.ts')
      const { applyV2 } = await import('/src/lib/sync/apply-v2.ts')
      const { useChatStore } = await import('/src/stores/chat.ts')
      const chat = useChatStore()
      const id = chat.activeId!
      const now = Date.now()
      const row = { ...(await db.conversations.get(id))!, updatedAt: now }
      const parentMid = chat.messages.at(-1)!.mid!
      const messages = [{ conversationId: id, mid: 'phone-1', parentMid, role: 'user' as const, content: 'Sent from the phone', createdAt: now }]
      await applyV2({ projects: [], conversations: [row], messages, wiki: [], wikiRevisions: [], tombstones: {} }, { now })
    })
    await expect(page.getByTestId('msg-user')).toHaveCount(4)
    await expect(page.getByTestId('msg-user').last()).toContainText('Sent from the phone')
    await page.waitForTimeout(300)
    expect(Math.abs((await sc.evaluate((el) => el.scrollTop)) - top)).toBeLessThanOrEqual(2)
    expect(await page.getByTestId('msg-user').first().evaluate((el) => (el as unknown as { __kept?: number }).__kept)).toBe(1)

    // 3. A message on ANOTHER branch (the phone edited the first question):
    //    nothing moves, only a navigator appears on that question.
    await page.evaluate(async () => {
      const { db } = await import('/src/lib/db.ts')
      const { applyV2 } = await import('/src/lib/sync/apply-v2.ts')
      const { useChatStore } = await import('/src/stores/chat.ts')
      const id = useChatStore().activeId!
      const now = Date.now()
      const row = { ...(await db.conversations.get(id))!, updatedAt: now }
      const messages = [{ conversationId: id, mid: 'phone-2', parentMid: null, role: 'user' as const, content: 'First question, edited on the phone', createdAt: now }]
      await applyV2({ projects: [], conversations: [row], messages, wiki: [], wikiRevisions: [], tombstones: {} }, { now })
    })
    await expect(page.getByTestId('msg-user').first().getByTestId('versions').locator('.bn')).toHaveText('1/2')
    await expect(page.getByTestId('msg-user')).toHaveCount(4)
    await expect(page.getByTestId('msg-user').first()).toContainText('First question')
    expect(await page.getByTestId('msg-user').first().evaluate((el) => (el as unknown as { __kept?: number }).__kept)).toBe(1)
  } finally { s.kill() }
})
