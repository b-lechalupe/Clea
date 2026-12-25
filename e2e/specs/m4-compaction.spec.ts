// Compaction: the trigger fires on the endpoint's own usage
// count, the wire carries checkpoint + verbatim tail, the chip shows, and
// a 3-failure cycle raises the Skip/Retry modal.
//
// The stub simulates an already-consumed context (PROMPT_TOKENS_BASE) so a
// short scripted conversation crosses the "10k left" trigger; it answers
// the compressor with a fixed checkpoint and can fail it on demand.
//
// Boundary reminder: the compressed region is everything STRICTLY before
// the second most recent user turn — with two user turns that region is
// empty, so the first compaction lands on the THIRD user turn.
//
// Three stubs: happy path (8775), all-fail -> modal + Skip (8776),
// fail-twice-then-succeed -> bounded-retry path (8777).
import { test, expect, type ChildProcess, type Page } from '@playwright/test'
import { startStub, completeOnboarding, reloadSettled } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const HAPPY = workerPort(8775)
const SKIP = workerPort(8776)
const RETRY = workerPort(8777)
const BASE = '22000' // used = base + a little -> 10k or less of a 32k context left

let happy: ChildProcess
let skip: ChildProcess
let retry: ChildProcess

test.beforeAll(async () => {
  happy = await startStub(HAPPY, { PROMPT_TOKENS_BASE: BASE })
  skip = await startStub(SKIP, { PROMPT_TOKENS_BASE: BASE, FAIL_COMPRESSION: '3' })
  retry = await startStub(RETRY, { PROMPT_TOKENS_BASE: BASE, FAIL_COMPRESSION: '2' })
})

test.afterAll(() => {
  happy?.kill()
  skip?.kill()
  retry?.kill()
})

/** Send a question and wait for the stub's echo of it, and for the turn
 *  to be DONE (`done` class = !streaming): the echo text can render a
 *  tick before isStreaming flips back, and a send in that window is
 *  correctly ignored by the store — the class is the reliable signal. */
async function ask(page: Page, q: string): Promise<void> {
  await page.getByTestId('composer-input').fill(q)
  await page.getByTestId('composer-input').press('Enter')
  const last = page.getByTestId('msg-assistant').last()
  await expect(last).toContainText(`${q}"`, { timeout: 15_000 })
  await expect(last).toHaveClass(/done/, { timeout: 15_000 })
}

/** The last non-compressor chat request body the stub saw. */
async function lastWire(port: number): Promise<{ role: string; content?: string }[]> {
  const res = await fetch(`http://127.0.0.1:${port}/last`)
  const body = (await res.json()) as { messages?: { role: string; content?: string }[] }
  return body.messages ?? []
}

/** Index, among the thread's children, of the thread child that holds
 *  `el` (a chip's test id sits on an inner row, not on the chip root). */
const idx = (el: Element) => {
  let n = el
  while (n.parentElement && n.parentElement.getAttribute('data-testid') !== 'messages') n = n.parentElement
  return [...n.parentElement!.children].indexOf(n)
}

/** Ask until the chip may appear: turns 1-2 are below/empty for the
 *  boundary, turn 3 is the first one that can compact. */
async function warm(page: Page): Promise<void> {
  await ask(page, 'First question about the sea')
  await expect(page.getByTestId('compaction-done')).toHaveCount(0)
  await ask(page, 'Second question about the sky')
  await expect(page.getByTestId('compaction-done')).toHaveCount(0)
}

test('compacts at the trigger: chip, checkpoint + verbatim tail on the wire, compressed region gone', async ({ page }) => {
  await completeOnboarding(page, HAPPY)
  await warm(page)

  // Turn 3: a boundary exists now — the chip appears once done.
  await ask(page, 'Third question about fire')
  const mark = page.getByTestId('compaction-done')
  await expect(mark).toBeVisible({ timeout: 15_000 })
  await expect(mark).toHaveText('Conversation compressed')

  // Turn 4: the wire must carry the checkpoint first, the verbatim tail
  // (turn 2 and on), and NONE of the compressed region (turn 1).
  await ask(page, 'Fourth question about ice')
  const wire = await lastWire(HAPPY)
  const text = wire.map((m) => m.content ?? '').join('\n')
  expect(wire[0].role).toBe('user') // no system: the root prompt is empty
  expect(wire[0].content).toContain('CHECKPOINT')
  expect(text).toContain('Second question about the sky') // verbatim tail
  expect(text).toContain('Third question about fire')
  expect(text).toContain('Fourth question about ice') // current turn
  // The compressed region (turn 1) is gone from the wire: neither its
  // question nor its answer rides along as a message. (The stub's own
  // [previous: …] echo may quote fragments INSIDE turn 2's answer — that
  // is turn 2's verbatim content, not the compressed region.)
  expect(wire.some((m) => m.content === 'First question about the sea')).toBe(false)
  expect(wire.some((m) => m.content === 'Hello! You said: "First question about the sea"')).toBe(false)

  // (Where the chip sits: see the compaction tests below.)
})

test('three failed attempts raise the modal; Skip keeps the full history', async ({ page }) => {
  await completeOnboarding(page, SKIP)
  await warm(page)
  await ask(page, 'Third question about fire')

  // All 3 attempts 500 -> the modal (never a native dialog).
  const modal = page.getByTestId('modal')
  await expect(modal).toBeVisible({ timeout: 15_000 })
  await expect(modal).toContainText('Compression failed')
  await page.getByTestId('modal-cancel').click() // "Skip compression"
  await expect(modal).toHaveCount(0)
  await expect(page.getByTestId('compaction-done')).toHaveCount(0)

  // The next request still carries the FULL history.
  await ask(page, 'Fourth question about ice')
  const text = (await lastWire(SKIP)).map((m) => m.content ?? '').join('\n')
  expect(text).toContain('First question about the sea')
  expect(text).not.toContain('CHECKPOINT')
})

test('confidential chats never compact (C5): no chip, nothing written', async ({ page }) => {
  await completeOnboarding(page, HAPPY)
  // A confidential conversation is session-only — never persisted,
  // so it can never carry a checkpoint either.
  await page.getByTestId('new-confidential').click()
  await expect(page.getByTestId('confidential-strip')).toBeVisible()
  await ask(page, 'Secret question one about the sea')
  await ask(page, 'Secret question two about the sky')
  await ask(page, 'Secret question three about fire')
  // The trigger would be due (same base), but compaction never runs:
  // no chip, no failure modal.
  await expect(page.getByTestId('compaction-done')).toHaveCount(0)
  await expect(page.getByTestId('compaction-running')).toHaveCount(0)
  await expect(page.getByTestId('modal')).toHaveCount(0)
})

test('two failures then success: the bounded retries end with the chip, no modal', async ({ page }) => {
  await completeOnboarding(page, RETRY)
  await warm(page)
  await ask(page, 'Third question about fire')

  // Attempts 1-2 fail (500), attempt 3 succeeds -> the chip, and the
  // failure modal never appears.
  const mark = page.getByTestId('compaction-done')
  await expect(mark).toBeVisible({ timeout: 20_000 })
  await expect(mark).toHaveText('Conversation compressed')
  await expect(page.getByTestId('modal')).toHaveCount(0)
})

// A compression in flight was invisible (on a
// LATER compression the "compressing" chip sat at the PREVIOUS anchor,
// turns above the bottom), and the user's sends during it failed (they
// left with the not-yet-compressed history while the server was busy with
// the compressor). Fix: the running chip sits at the bottom, where the
// compression was triggered; sending (and edit-resend) is blocked in that
// conversation until it ends, with a line that says why.


test('CMP-UX: a later compression shows its running chip at the bottom of the thread', async ({ page }) => {
  const port = workerPort(8721)
  const s = await startStub(port, { PROMPT_TOKENS_BASE: BASE, COMPRESS_HANG_AFTER: '1' })
  try {
    await completeOnboarding(page, port)
    await warm(page)
    await ask(page, 'Third question about fire')
    await expect(page.getByTestId('compaction-done')).toBeVisible({ timeout: 15_000 })
    // Turn 4: a second compression starts and hangs.
    await ask(page, 'Fourth question about ice')
    const run = page.getByTestId('compaction-running')
    await expect(run).toBeVisible({ timeout: 15_000 })
    const runIdx = await run.evaluate(idx)
    const lastMsgIdx = await page.getByTestId('messages').locator('.msg').last().evaluate(idx)
    expect(runIdx).toBeGreaterThan(lastMsgIdx)
  } finally { s.kill() }
})

// The "wait" line under the composer was not in the
// mockups and reads out of place — removed; the disabled buttons and the
// running chip say enough.
test('CMP-UX: no send and no edit-resend while this conversation compresses; no extra line', async ({ page }) => {
  const port = workerPort(8722)
  const s = await startStub(port, { PROMPT_TOKENS_BASE: BASE, COMPRESS_HANG: '1' })
  try {
    await completeOnboarding(page, port)
    await warm(page)
    await ask(page, 'Third question about fire')
    await expect(page.getByTestId('compaction-running')).toBeVisible({ timeout: 15_000 })

    await expect(page.getByTestId('compaction-wait')).toHaveCount(0)
    await expect(page.getByText('Wait for the compression to finish')).toHaveCount(0)

    const input = page.getByTestId('composer-input')
    await input.fill('Fourth question about ice')
    await expect(page.getByTestId('send-btn')).toBeDisabled()
    await input.press('Enter')
    await page.waitForTimeout(800)
    await expect(page.getByTestId('msg-user')).toHaveCount(3)
    await expect(input).toHaveValue('Fourth question about ice') // the draft is kept
    // Edit-and-resend would send the same way: its buttons are off too.
    const edits = page.getByTestId('edit-message')
    expect(await edits.count()).toBeGreaterThan(0)
    for (const b of await edits.all()) await expect(b).toBeDisabled()
  } finally { s.kill() }
})

test('CMP-UX: another conversation can still send while one compresses', async ({ page }) => {
  const port = workerPort(8723)
  const s = await startStub(port, { PROMPT_TOKENS_BASE: BASE, COMPRESS_HANG: '1' })
  try {
    await completeOnboarding(page, port)
    await warm(page)
    await ask(page, 'Third question about fire')
    await expect(page.getByTestId('compaction-running')).toBeVisible({ timeout: 15_000 })
    await page.getByTestId('new-conversation').click()
    await ask(page, 'A fresh question elsewhere')
  } finally { s.kill() }
})

// The compression belongs to the end of the
// answer. (2) From the moment the answer ends, sending is blocked — no
// window where the send button is back before the compression starts.
// (4) The done chip sits where the compression happened: right after the
// answer that triggered it (not at the anchor, two exchanges above, out of
// sight), and stays there after a reload.

test('CMP-R: the send button never comes back between the answer and the compression', async ({ page }) => {
  const port = workerPort(8724)
  const s = await startStub(port, { PROMPT_TOKENS_BASE: BASE, COMPRESS_HANG: '1' })
  try {
    await completeOnboarding(page, port)
    await warm(page)
    // Watch every DOM state from the moment the turn streams: once the
    // Stop button has been seen, a state with no Stop button and an
    // enabled edit button (sending is possible again) is the gap.
    await page.evaluate(() => {
      const w = window as unknown as { __gap: boolean; __armed: boolean }
      w.__gap = false
      w.__armed = false
      new MutationObserver(() => {
        if (document.querySelector('[data-testid=stop-btn]')) { w.__armed = true; return }
        if (w.__armed && document.querySelector('button.icon-btn[data-testid=edit-message]:not([disabled])')) w.__gap = true
      }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
    })
    await page.getByTestId('composer-input').fill('Third question about fire')
    await page.getByTestId('composer-input').press('Enter')
    await expect(page.getByTestId('compaction-running')).toBeVisible({ timeout: 15_000 })
    const edits = page.locator('button.icon-btn[data-testid=edit-message]')
    expect(await edits.count()).toBeGreaterThan(0)
    for (const b of await edits.all()) await expect(b).toBeDisabled()
    expect(await page.evaluate(() => (window as unknown as { __armed: boolean }).__armed), 'the turn streamed').toBe(true)
    expect(await page.evaluate(() => (window as unknown as { __gap: boolean }).__gap), 'no send window before the compression').toBe(false)
  } finally { s.kill() }
})

test('CMP-R: the done chip sits right after the answer that triggered it, also after a reload', async ({ page }) => {
  const port = workerPort(8725)
  const s = await startStub(port, { PROMPT_TOKENS_BASE: BASE })
  try {
    await completeOnboarding(page, port)
    await warm(page)
    await ask(page, 'Third question about fire')
    const mark = page.getByTestId('compaction-done')
    await expect(mark).toBeVisible({ timeout: 15_000 })
    const third = page.getByTestId('msg-assistant').nth(2)
    expect(await mark.evaluate(idx)).toBe((await third.evaluate(idx)) + 1)

    await expect(page.getByTestId('conv-list')).toContainText('Stub Title', { timeout: 10_000 })
    await reloadSettled(page)
    await page.getByTestId('conv-list').getByText('Stub Title').click()
    await expect(mark).toBeVisible()
    expect(await mark.evaluate(idx)).toBe((await page.getByTestId('msg-assistant').nth(2).evaluate(idx)) + 1)
  } finally { s.kill() }
})
