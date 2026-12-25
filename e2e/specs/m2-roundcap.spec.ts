// No tool-round bound. The app used to stop after 5 tool rounds and send
// one last request WITHOUT tools to force an answer in words; a real
// model doing web research then wrote its tool calls as raw text into the
// answer. KISS — no bound, no tool-less request; a model that loops is
// stopped by the user with Stop (the target is technical and knows models
// can loop).
//
// The stub: TOOL_SEQUENCE plays a long research (12 calls, one per
// round, then an answer echoing the last result); TOOL_LOOPS=1 never stops
// calling.
import { test, expect, type Page } from '@playwright/test'
import { startStub, completeOnboarding, reloadSettled } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const ROUNDS = 12 // well past the old bound of 5

async function ask(page: Page, port: number) {
  await completeOnboarding(page, port)
  await page.getByTestId('composer-input').fill('long question')
  await page.getByTestId('composer-input').press('Enter')
}

test('a long research runs every round with its tools and ends with the model’s answer', async ({ page }) => {
  const port = workerPort(8775)
  const seq = Array.from({ length: ROUNDS }, (_, i) => ({ name: 'wiki_search', args: { query: `q${i + 1}` } }))
  const stub = await startStub(port, { TOOLS: '1', TOOL_SEQUENCE: JSON.stringify(seq) })
  const persistErrors: string[] = []
  page.on('console', (m) => { if (m.text().includes('failed to persist')) persistErrors.push(m.text()) })
  try {
    await ask(page, port)
    const answer = page.getByTestId('msg-assistant').last()
    await expect(answer).toHaveClass(/done/, { timeout: 30_000 })
    // All twelve searches ran (one wiki line), then the model answered.
    await expect(answer.getByTestId('tool-activity')).toHaveCount(1)
    await expect(answer.getByTestId('tool-activity').locator('.lnb')).toHaveText(`Wiki consulted, ${ROUNDS} searches`)
    await expect(answer).toContainText('The tool said:')
    await expect(page.getByTestId('msg-error')).toHaveCount(0)
    await expect(page.getByTestId('msg-stopped')).toHaveCount(0)
    // (No /last check: the title request lands there last. The stub plays
    // the sequence only for requests that carry tools, so twelve searches
    // prove the tools rode along every round.)

    // Persisted like any answer (the old DataCloneError check stays).
    await expect(page.getByTestId('conv-list')).toContainText('Stub Title', { timeout: 10_000 })
    expect(persistErrors, 'no failed persist').toEqual([])
    await reloadSettled(page)
    await page.getByTestId('conv-list').getByText('Stub Title').click()
    const kept = page.getByTestId('msg-assistant').last()
    await expect(kept).toContainText('The tool said:')
    await expect(kept.getByTestId('tool-activity').locator('.lnb')).toHaveText(`Wiki consulted, ${ROUNDS} searches`)
  } finally { stub.kill() }
})

test('a model that never stops calling runs until the user presses Stop', async ({ page }) => {
  const port = workerPort(8778)
  const stub = await startStub(port, { TOOLS: '1', TOOL_LOOPS: '1', TITLE_HANG: '1' })
  try {
    await ask(page, port)
    const answer = page.getByTestId('msg-assistant').last()
    // Same tool, nothing to tell apart: one line "label ×n" — past the old bound.
    await expect
      .poll(async () => Number(/×(\d+)/.exec((await answer.getByTestId('tool-activity').first().textContent()) ?? '')?.[1] ?? 0), { timeout: 30_000 })
      .toBeGreaterThan(ROUNDS)
    await expect(page.getByTestId('stop-btn')).toBeVisible()
    await page.getByTestId('stop-btn').click()
    await expect(answer.getByTestId('msg-stopped')).toBeVisible()
    await expect(page.getByTestId('msg-error')).toHaveCount(0)
    await expect(page.getByTestId('stop-btn')).toBeHidden()
  } finally { stub.kill() }
})
