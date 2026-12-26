// Smoke test — "the settings shell works end to end".
//
// Scenario (first run, empty IndexedDB):
//   1. App boots to the settings gate.
//   2. User fills endpoint URL/port pointing at the local stub server.
//   3. "Test connection" reaches the stub's GET /v1/models and reports
//      the 2 models it found.
//   4. User picks a chat model (+ embedding model) and saves.
//   5. The chat appears (sidebar with an empty conversation list).
//   6. Reload: settings persisted in IndexedDB => straight to the chat.
//   7. Language toggle switches the whole gate to French and back.
import { test, expect, type ChildProcess } from '@playwright/test'
import { spawn } from 'node:child_process'
import { isInsecureHttpFromHttps } from '../../src/lib/llm'
import { startStub, reloadSettled } from '../helpers/stub'
import { fileURLToPath } from 'node:url'
import { workerPort } from '../helpers/ports'

// Path of the stub server script, resolved from this spec's location
// (spec files are ESM, so __dirname is not available).
const STUB_SCRIPT = fileURLToPath(new URL('../../tests/stub-server.mjs', import.meta.url))

const STUB_PORT = workerPort(8765)

let stub: ChildProcess

test.beforeAll(async () => {
  // Start the stub OpenAI endpoint for the duration of the spec.
  stub = spawn(
    process.execPath,
    [STUB_SCRIPT],
    { env: { ...process.env, PORT: String(STUB_PORT) }, stdio: 'ignore' },
  )
  // Wait until it accepts connections.
  await new Promise<void>((resolve, reject) => {
    const tries = setInterval(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${STUB_PORT}/v1/models`)
        if (res.ok) { clearInterval(tries); resolve() }
      } catch { /* not up yet */ }
    }, 100)
    setTimeout(() => { clearInterval(tries); reject(new Error('stub did not start')) }, 5000)
  })
})

test.afterAll(() => stub?.kill())

test('onboarding gate: test connection, pick models, save, persist', async ({ page }) => {
  // 1. First run => settings gate.
  await page.goto('/')
  const gate = page.getByTestId('settings-gate')
  await expect(gate).toBeVisible()

  // 2. Fill the endpoint field: full URL with the port.
  await page.getByTestId('endpoint-url').fill(`http://127.0.0.1:${STUB_PORT}`)

  // 3. Test connection => the stub's model list appears.
  await page.getByTestId('test-connection').click()
  await expect(page.getByTestId('test-result')).toBeVisible()
  // The stub advertises 3 models (one of them image-only).
  await expect(page.getByTestId('test-result')).toContainText('3')
  // No embeddings model picked yet — the probe says lexical-only.
  await expect(page.getByTestId('embed-result')).toContainText('lexical-only')

  // The chat-model field became a <select> populated with the 2 models.
  const chatSelect = page.getByTestId('chat-model-select')
  await expect(chatSelect).toBeVisible()
  await chatSelect.selectOption('stub-chat-model')
  // The embeddings fields are behind a disclosure now.
  await page.getByTestId('advanced-details').click()
  await page.getByTestId('embeddings-model-select').selectOption('stub-embed-model')

  // Picking the embeddings model probes it at once (no second
  // click on Test) — the stub answers POST /v1/embeddings, so the line
  // reports semantic search available; the old "lexical-only" is gone.
  await expect(page.getByTestId('embed-result')).toContainText('Embeddings OK')
  // The other way: back to no model, the line follows — the old
  // "Embeddings OK" must not stay on screen.
  await page.getByTestId('embeddings-model-select').selectOption('')
  await expect(page.getByTestId('embed-result')).toContainText('lexical-only')
  await page.getByTestId('embeddings-model-select').selectOption('stub-embed-model')
  await expect(page.getByTestId('embed-result')).toContainText('Embeddings OK')

  // 4. Save => 5. the chat (empty conversation list).
  await page.getByTestId('save-settings').click()
  await expect(page.getByTestId('conv-list')).toBeVisible()

  // 6. Reload => settings came back from IndexedDB, gate is skipped.
  await reloadSettled(page)
  await expect(page.getByTestId('conv-list')).toBeVisible()
  await expect(gate).toHaveCount(0)
})

// Two tests in flight: the older, slower one must not
// overwrite the result of the newer one.
test('a stale connection test loses to the newer one', async ({ page }) => {
  const slow = await startStub(workerPort(8793), { MODELS_DELAY_MS: '1200', MODELS_IDS: 'slow-model' })
  const fast = await startStub(workerPort(8794), { MODELS_IDS: 'fast-model' })
  try {
    await page.goto('/')
    const url = page.getByTestId('endpoint-url')
    await url.fill(`http://127.0.0.1:${workerPort(8793)}`)
    await url.blur() // slow test in flight
    await url.fill(`http://127.0.0.1:${workerPort(8794)}`)
    await url.blur() // newer test
    await expect(page.getByTestId('chat-model-select')).toContainText('fast-model')
    await page.waitForTimeout(1400) // the slow answer lands after
    await expect(page.getByTestId('chat-model-select')).toContainText('fast-model')
  } finally {
    slow.kill()
    fast.kill()
  }
})

// Embeddings belong to search, not to the first run.
test('the first run asks for the endpoint, not for embeddings', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('endpoint-url')).toBeVisible()
  await expect(page.getByTestId('embeddings-url')).toBeHidden()
  await page.getByTestId('advanced-details').click()
  await expect(page.getByTestId('embeddings-url')).toBeVisible()
  // The label says "server", not "OpenAI account".
  await expect(page.getByLabel('Server URL')).toBeVisible()
})

// With an error message beside it the button used to break onto two
// lines and shift the whole card.
test('the Test connection button stays on one line', async ({ page }) => {
  await page.goto('/')
  const btn = page.getByTestId('test-connection')
  await expect(btn).toHaveCSS('white-space', 'nowrap')
})

test('language toggle switches the gate to French', async ({ page }) => {
  // Playwright gives each test a fresh browser context, i.e. a fresh
  // IndexedDB, so this is a first run again.
  await page.goto('/')
  const gate = page.getByTestId('settings-gate')
  await expect(gate).toBeVisible()

  // English title first.
  await expect(gate.locator('h1')).toHaveText('Welcome to Clea')

  // Toggle => French.
  await page.getByTestId('lang-toggle').click()
  await expect(gate.locator('h1')).toHaveText('Bienvenue chez Clea')

  // Toggle back => English (and the choice is what gets persisted on save).
  await page.getByTestId('lang-toggle').click()
  await expect(gate.locator('h1')).toHaveText('Welcome to Clea')
})

// The warning must not flag the main local setup (HTTPS app served
// from a LAN host, llama.cpp on loopback) — browsers treat loopback as
// trustworthy, and the check has to be case-insensitive.
test('HTTPS page: plain-HTTP non-loopback flagged, loopback allowed (P1-2)', () => {
  for (const base of ['http://localhost:12434', 'localhost:12434', 'http://127.0.0.1:12434', 'http://[::1]:12434', 'http://llm.localhost:8080']) {
    expect(isInsecureHttpFromHttps(base, 'https:')).toBe(false)
  }
  for (const base of ['http://lan-box:12434', 'HTTP://LAN-BOX:12434', 'http://192.168.1.x:12434']) {
    expect(isInsecureHttpFromHttps(base, 'https:')).toBe(true)
  }
  expect(isInsecureHttpFromHttps('http://lan-box:12434', 'http:')).toBe(false)
})

// Nothing outside the app's own origin is fetched at startup —
// the display fonts are bundled, so no font host (and no Google STUN) is
// contacted just to open the app.
test('the app has a favicon (no 404 on every load)', async ({ page }) => {
  await page.goto('/')
  const icon = page.locator('link[rel="icon"][type="image/svg+xml"]')
  await expect(icon).toHaveAttribute('href', '/brand/favicon.svg')
})

test('the page loads without a single third-party request (P2-5)', async ({ page }) => {
  const hosts = new Set<string>()
  page.on('request', (req) => hosts.add(new URL(req.url()).host))
  await page.goto('/')
  await expect(page.getByTestId('settings-gate')).toBeVisible()
  expect([...hosts].filter((h) => h !== '127.0.0.1:5173')).toEqual([])

  // The self-hosted faces are genuinely usable, not just declared.
  const loaded = await page.evaluate(async () => {
    await document.fonts.load('16px "Fraunces Variable"')
    await document.fonts.load('16px "Newsreader Variable"')
    return (
      document.fonts.check('16px "Fraunces Variable"') &&
      document.fonts.check('16px "Newsreader Variable"')
    )
  })
  expect(loaded).toBe(true)
})
