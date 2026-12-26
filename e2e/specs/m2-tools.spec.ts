// The assistant edits its own project prompt through the
// `project_prompt_update` tool: the call lands in the project row
// (verified through the UI editor — nobody typed it there), the
// activity line shows, and the new prompt scopes to the project that
// asked for it. Plus: confidential chats send only the local read-only
// tools, and an endpoint that 4xx's on `tools` demotes the turn and
// shows a notice.
//
// The stub (TOOLS=1, TOOL_CALLS=1) answers the FIRST request that
// carries `tools` with a call to `project_prompt_update` whose
// `content` is the user's message — the model's "distill the ask" step,
// canned. One call only, so later turns behave normally.

import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub, completeOnboarding, reloadSettled } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8768)

// The stub answers with a tool call only for the prompt test's message
// (TOOL_QUERY_MATCH, a stateless gate — TOOL_CALLS=1 caps it at one).
// The confidential test's "hello" must never consume the call, whatever
// the order or the timing: a process-global counter alone would hand it
// to whichever turn reached the stub first.

/** Send `text` from the composer. */
async function say(page: Page, text: string): Promise<void> {
  await page.getByTestId('composer-input').fill(text)
  await page.getByTestId('composer-input').press('Enter')
}

let stub: ChildProcess

test.beforeAll(async () => {
  stub = await startStub(PORT, { TOOLS: '1', TOOL_CALLS: '1', TOOL_QUERY_MATCH: 'Always be terse.' })
})

test.afterAll(() => stub?.kill())

test('the assistant updates the project prompt via the tool, not the UI', async ({ page }) => {
  await completeOnboarding(page, PORT)

  await page.getByTestId('all-projects-btn').click()
  await page.getByTestId('modal-input').fill('Studio')
  await page.getByTestId('modal-confirm').click()

  // The canned model call: the user's message becomes the new prompt.
  await say(page, 'Always be terse.')
  // The tool ran, as a quiet readable line (its done label) — never raw JSON.
  await expect(page.getByTestId('tool-activity')).toHaveText('Project instructions updated', { timeout: 15_000 })
  // …and the round-trip completed (the model read the tool's result).
  await expect(page.getByTestId('msg-assistant').last()).toContainText('The tool said:', { timeout: 10_000 })

  // Regression (DataCloneError): a turn that completes a tool call must be
  // PERSISTED, not just live in memory — the toolTrace used to be read back
  // from the reactive `live` proxy, db.messages.add threw, and the .catch()
  // swallowed it, so those turns vanished on reload and in every sync.
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const database = await new Promise<IDBDatabase>((res, rej) => {
          const r = indexedDB.open('clea')
          r.onsuccess = () => res(r.result)
          r.onerror = () => rej(r.error)
        })
        const rows = await new Promise<{ role?: string; toolTrace?: unknown[] }[]>((res, rej) => {
          const q = database.transaction('messages', 'readonly').objectStore('messages').getAll()
          q.onsuccess = () => res(q.result as { role?: string; toolTrace?: unknown[] }[])
          q.onerror = () => rej(q.error)
        })
        return rows.filter((m) => m.role === 'assistant' && (m.toolTrace?.length ?? 0) > 0).length
      }),
    )
    .toBeGreaterThan(0)

  // …and the mention SURVIVES a reload: the marks are persisted with the
  // row (or derived from its trace), not just live in memory.
  await reloadSettled(page)
  await page.getByTestId('project').filter({ hasText: 'Studio' }).click()
  await page.getByTestId('conv-list').getByRole('button').first().click()
  await expect(page.getByTestId('tool-activity')).toHaveText('Project instructions updated', { timeout: 10_000 })

  // It landed in the project row — the UI editor now shows it.
  await page.locator('[data-testid="proj-block"] .it').filter({ hasText: 'Studio' }).getByTestId('project-gear').click()
  // The canned tool call captured the stamped first message.
  await expect(page.getByTestId('modal-prompt')).toHaveValue(/Always be terse\.$/)
  await page.getByTestId('settings-leave').click() // Nothing changed → Back to chat
  await expect(page.getByTestId('project-settings')).toHaveCount(0)

  // …and it is live on this project's next request.
  await page.getByTestId('new-conversation').click()
  await say(page, 'hello')
  // The bubble truncates long text (ellipsis) — prove it from the store,
  // which holds the full prompt.
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const database = await new Promise<IDBDatabase>((res, rej) => {
          const r = indexedDB.open('clea')
          r.onsuccess = () => res(r.result)
          r.onerror = () => rej(r.error)
        })
        const rows = await new Promise<{ name?: string; systemPrompt?: string }[]>((res, rej) => {
          const q = database.transaction('projects', 'readonly').objectStore('projects').getAll()
          q.onsuccess = () => res(q.result as { name?: string; systemPrompt?: string }[])
          q.onerror = () => rej(r.error)
        })
        return rows.find((p) => p.name === 'Studio')?.systemPrompt ?? ''
      }),
    )
    .toMatch(/Always be terse\.$/)

  // Scope: the root project never carried it.
  await page.getByTestId('project').filter({ hasText: 'Clea' }).click()
  await page.getByTestId('new-conversation').click()
  await say(page, 'hello')
  await expect(page.getByTestId('msg-assistant').last()).not.toContainText('system:', { timeout: 10_000 })
})

test('a confidential chat sends exactly the local read-only tools', async ({ page }) => {
  await completeOnboarding(page, PORT)

  await page.getByTestId('new-confidential').click()
  await expect(page.getByTestId('confidential-strip')).toBeVisible()
  await say(page, 'hello')
  await expect(page.getByTestId('msg-assistant').last())
    .toContainText('hello"', { timeout: 10_000 })

  // As reworded (2026-11): confidential is not "no tools" — it is
  // "local and read-only only". Assert exactly what went on the wire.
  const last = (await (await fetch(`http://127.0.0.1:${PORT}/last`)).json()) as {
    tools?: { function: { name: string } }[]
  }
  expect((last.tools ?? []).map((t) => t.function.name).sort()).toEqual([
    'conv_read',
    'conv_search',
    'wiki_open',
    'wiki_search',
  ])
})

test('endpoint without tool support: chat works, notice shows', async ({ page }) => {
  // Its own stub: 400 on any request that carries `tools`.
  const port = workerPort(8770)
  const rejecting = await startStub(port, { REJECT_TOOLS: '1' })
  try {
    await completeOnboarding(page, port)

    // The 4xx is invisible: the turn is retried without tools and lands.
    await page.getByTestId('composer-input').fill('hello')
    await page.getByTestId('composer-input').press('Enter')
    await expect(page.getByTestId('msg-assistant').last())
      .toContainText('hello"', { timeout: 10_000 })
    await expect(page.getByTestId('msg-error')).toHaveCount(0)
    await expect(page.getByTestId('tools-notice')).toBeVisible()

    // Dismissible…
    await page.getByTestId('tools-notice-dismiss').click()
    await expect(page.getByTestId('tools-notice')).toHaveCount(0)

    // …and re-shown when the next turn demotes again.
    await page.getByTestId('composer-input').fill('again')
    await page.getByTestId('composer-input').press('Enter')
    await expect(page.getByTestId('msg-assistant').last())
      .toContainText('again"', { timeout: 10_000 })
    await expect(page.getByTestId('tools-notice')).toBeVisible({ timeout: 10_000 })
  } finally {
    rejecting.kill()
  }
})
