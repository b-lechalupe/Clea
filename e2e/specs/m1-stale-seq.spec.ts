// After a sync renumbers message seqs, the in-memory
// UiMessages keep their OLD seqs. regenerate / edit-resend must address
// rows by mid, not seq, or they delete/update the wrong row (possibly in
// another conversation).
// Sync V2 (conversation trees): regenerate and edit-resend no
// longer delete or update ANY row — they add a sibling. These tests now
// pin that: after a renumber, every old row is still there, untouched.
//
// The renumbering is simulated directly in IndexedDB (delete + re-add at
// a new seq — what the removed V1 sync apply did), while the app keeps its
// stale in-memory state: no reload, no store touch.

import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8766)

let stub: ChildProcess

test.beforeAll(async () => {
  stub = await startStub(PORT)
})

test.afterAll(() => stub?.kill())

/** Simulate a sync renumber: the assistant row moves to a fresh seq. */
async function renumberAssistant(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('clea')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('messages', 'readwrite')
        const store = tx.objectStore('messages')
        const req = store.getAll()
        req.onsuccess = () => {
          const rows = req.result as Array<Record<string, unknown>>
          store.clear()
          rows.forEach((row, i) => store.put({ ...row, seq: row.role === 'assistant' ? 1000 + i : (row.seq as number) }))
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
  })
}

test('regenerate after a seq renumber adds a version and deletes nothing', async ({ page }) => {
  await completeOnboarding(page, PORT)
  await page.getByTestId('new-conversation').click()
  await page.getByTestId('composer-input').fill('Stale seq please')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('msg-assistant')).toContainText('You said:')
  await expect(page.getByTestId('stop-btn')).toHaveCount(0)

  // Sync-like renumber: the in-memory assistant message still thinks its
  // seq is 2; in the DB it now sits at 1000. A seq-based delete would
  // hit nothing (or worse, a foreign row), leaving the OLD answer in the
  // DB next to the fresh one.
  await renumberAssistant(page)

  await page.getByTestId('regenerate').click()
  await expect(page.getByTestId('msg-assistant')).toHaveCount(1)
  await expect(page.getByTestId('msg-assistant')).toContainText('You said:')

  // Trees: the old answer stays as a version (one shown on screen, two
  // rows). Poll: the fresh answer is persisted in the stream's `finally`.
  await expect.poll(async () => {
    const rows = await readMessages(page)
    return {
      user: rows.filter((m) => m.role === 'user').length,
      assistant: rows.filter((m) => m.role === 'assistant').length,
    }
  }, { timeout: 10_000 }).toEqual({ user: 1, assistant: 2 })
})

test('regenerate in a conversation with a fork keeps the fork\'s shared rows', async ({ page }) => {
  await completeOnboarding(page, PORT)
  await page.getByTestId('new-conversation').click()
  await page.getByTestId('composer-input').fill('Fork me')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('msg-assistant')).toContainText('You said:')
  // regenerate() is a no-op while the stream is still finalizing — the
  // last render lands slightly before `finally` clears `isStreaming`.
  await expect(page.getByTestId('stop-btn')).toHaveCount(0)

  // Simulate a sync fork: a second conversation holding COPIES of
  // the shared history — the same mids as the original's rows. An
  // unscoped mid-delete in regenerate would remove the fork's copy of
  // the shared assistant message too.
  const sharedMid = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('clea')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    try {
      const convs = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
        const q = db.transaction('conversations', 'readonly').objectStore('conversations').getAll()
        q.onsuccess = () => resolve(q.result as Record<string, unknown>[])
        q.onerror = () => reject(q.error)
      })
      const active = convs[0]
      const idbReq = <T>(req: IDBRequest<T>): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
      const rows = (await idbReq(db.transaction('messages', 'readonly').objectStore('messages').getAll())) as Array<Record<string, unknown>>
      const shared = rows.find((r) => r.conversationId === active.id && r.role === 'assistant')
      if (!shared) throw new Error('no assistant row in the active conversation')
      const sharedMid = shared.mid as string
      // One request at a time, each awaited: a throw surfaces as the
      // evaluate's error instead of aborting a transaction opaquely.
      const tx = db.transaction(['conversations', 'messages'], 'readwrite')
      const convsStore = tx.objectStore('conversations')
      const msgsStore = tx.objectStore('messages')
      await idbReq(convsStore.put({ id: 'conv-fork', projectId: active.projectId, title: 'Fork', confidential: false, model: active.model, createdAt: Date.now(), updatedAt: Date.now() }))
      for (const r of rows.filter((r) => r.conversationId === active.id)) {
        // seq: stripped so autoIncrement assigns the copy a fresh key.
        const { seq: _seq, ...rest } = r
        await idbReq(msgsStore.put({ ...rest, conversationId: 'conv-fork' }))
      }
      return sharedMid
    } finally {
      db.close()
    }
  })
  expect(sharedMid).toBeTruthy()

  await page.getByTestId('regenerate').click()
  await expect(page.getByTestId('msg-assistant')).toContainText('You said:')

  // Poll: the fresh answer is persisted in the stream's `finally`.
  // Trees: nothing is deleted, so the shared mid still exists in BOTH
  // conversations — the fork's copy above all.
  await expect.poll(async () => {
    const rows = await readMessages(page)
    return rows.filter((m) => m.role === 'assistant').length
  }, { timeout: 10_000 }).toBe(3)
  const holders = (await readMessages(page)).filter((m) => m.mid === sharedMid).map((m) => m.conversationId)
  expect(holders).toHaveLength(2)
  expect(holders).toContain('conv-fork')
})

test('edit-resend after a seq renumber adds a version and mutates nothing', async ({ page }) => {
  await completeOnboarding(page, PORT)
  await page.getByTestId('new-conversation').click()
  await page.getByTestId('composer-input').fill('First question')
  await page.getByTestId('composer-input').press('Enter')
  await expect(page.getByTestId('msg-assistant')).toContainText('You said:')
  await expect(page.getByTestId('stop-btn')).toHaveCount(0)
  await renumberAssistant(page)

  // Edit the user message: trees add a sibling question and its answer;
  // the old question and answer stay, unmodified.
  await page.getByTestId('edit-message').first().click()
  await page.getByTestId('edit-box').fill('Edited question')
  await page.getByTestId('edit-save').click()
  await expect(page.getByTestId('msg-user')).toHaveCount(1)
  await expect(page.getByTestId('msg-user')).toContainText('Edited question')
  await expect(page.getByTestId('msg-assistant')).toContainText('Edited question"')

  // Poll: the fresh answer is persisted in the stream's `finally`,
  // slightly after it last renders.
  await expect.poll(async () => {
    const rows = await readMessages(page)
    return {
      user: rows.filter((m) => m.role === 'user').length,
      assistant: rows.filter((m) => m.role === 'assistant').length,
    }
  }, { timeout: 10_000 }).toEqual({ user: 2, assistant: 2 })
  const state = await readMessages(page)
  expect(state.filter((m) => m.role === 'user').map((m) => m.content).sort()).toEqual(['Edited question', 'First question'])
})

async function readMessages(page: Page): Promise<Array<{ role: string; content: string; mid?: string; conversationId: string }>> {
  return page.evaluate(
    () =>
      new Promise<Array<{ role: string; content: string; mid?: string; conversationId: string }>>((resolve, reject) => {
        const r = indexedDB.open('clea')
        r.onsuccess = () => {
          const db = r.result
          const req = db.transaction('messages', 'readonly').objectStore('messages').getAll()
          req.onsuccess = () => {
            db.close()
            resolve((req.result as Array<Record<string, unknown>>).map((m) => ({ role: m.role as string, content: m.content as string, mid: m.mid as string | undefined, conversationId: m.conversationId as string })))
          }
          req.onerror = () => reject(req.error)
        }
        r.onerror = () => reject(r.error)
      }),
  )
}
