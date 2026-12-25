// — conversation exploration: a project conversation finds and
// re-reads a past conversation of the ROOT project (the {home, current}
// scope, same lanes as the wiki), with the activity line. The
// host-side scope proof (another project is unreachable) is in the unit
// tests (tests/conv-tools.test.ts) — the e2e proves the model path.
//
// Stub: TOOLS=1, TOOL_CALLS=1, TOOL_NAME=conv_search,
// TOOL_QUERY_MATCH=FRIDAY — the canned conv_search fires only when the
// user's message is exactly the search term (the seed conversation's text
// is not), so it hits on the project turn and nowhere else.

import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8774)

/** Send `text` from the composer. */
async function say(page: Page, text: string): Promise<void> {
  await page.getByTestId('composer-input').fill(text)
  await page.getByTestId('composer-input').press('Enter')
}

let stub: ChildProcess

test.beforeAll(async () => {
  stub = await startStub(PORT, { TOOLS: '1', TOOL_CALLS: '1', TOOL_NAME: 'conv_search', TOOL_QUERY_MATCH: 'FRIDAY' })
})

test.afterAll(() => stub?.kill())

test('a project conversation finds a root conversation via conv_search', async ({ page }) => {
  await completeOnboarding(page, PORT)

  // The past conversation lives in the Clea (root) project.
  await page.getByTestId('new-conversation').click()
  await say(page, 'The deadline is FRIDAY.')
  await expect(page.getByTestId('msg-assistant').last())
    .toContainText('The deadline is FRIDAY."', { timeout: 10_000 })

  // A new project: the next conversation lives there, so the root
  // conversation is in the OTHER lane — reachable only because the scope
  // is {home, current}, like the wiki.
  await page.getByTestId('all-projects-btn').click()
  await page.getByTestId('modal-input').fill('Studio')
  await page.getByTestId('modal-confirm').click()
  // Creating the project opens it: wait, or the message below can still
  // land in the previous conversation.
  await expect(page.getByTestId('ctx')).toContainText('Studio')

  // The canned model call searches for exactly this text.
  await say(page, 'FRIDAY')
  // The tool ran, as a quiet readable line — never raw JSON.
  await expect(page.getByTestId('tool-activity')).toContainText('Conversations searched, 1 search')
  // …and the round-trip completed: the model read the tool's result, which
  // carries the root conversation's snippet.
  const answer = page.getByTestId('msg-assistant').last()
  await expect(answer).toContainText('The tool said:', { timeout: 10_000 })
  await expect(answer).toContainText('deadline is FRIDAY')
  await expect(answer).toContainText('Clea') // the hit is labelled with its lane
})
