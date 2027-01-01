// Image attachments: the `+` shows only when the selected model lists
// 'image' in architecture.input_modalities; raster files ride the wire
// as image_url parts with their data URL verbatim (and again, unchanged,
// on later turns); an SVG is rasterized to PNG at intake and rides the
// same image_url path, as one user message with the other attachments.
// The stub runs with VISION_MODELS=1 (stub-vision-model / stub-text-model).
import { test, expect, type ChildProcess } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8765)

let stub: ChildProcess

test.beforeAll(async () => {
  // LAST_SKIP_TITLE: the title request follows the first answer and
  // would overwrite /last before the assertions read it.
  stub = await startStub(PORT, { VISION_MODELS: '1', LAST_SKIP_TITLE: '1' })
})

test.afterAll(() => stub?.kill())

// 1x1 transparent PNG.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8zQ8AAwMCAO+ip1sAAAAASUVORK5CYII='
const PNG_URL = `data:image/png;base64,${PNG_B64}`
const SVG_TEXT =
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100"><rect width="200" height="100" fill="#336699"/></svg>'
// An SVG with no dimensions at all: rasterized at the browser's default
// object size (300x150), scaled to the 1024 long edge.
const SVG_NO_DIMS = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>'
// Only one numeric dimension, no viewBox: the browser supplies the rest.
const SVG_SINGLE_DIM =
  '<svg xmlns="http://www.w3.org/2000/svg" width="100"><rect width="100" height="50" fill="#336699"/></svg>'
// Not an SVG at all: the image fails to load and the file is dropped.
const SVG_INVALID = 'not an svg at all'
// Mostly transparent: only a small rect, the rest has no background.
const SVG_TRANSPARENT =
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100"><rect x="80" y="30" width="40" height="40" fill="#336699"/></svg>'

async function lastBody() {
  const res = await fetch(`http://127.0.0.1:${PORT}/last`)
  return JSON.parse(await res.text()) as { messages: { role: string; content: unknown }[] }
}

const userMessages = (body: { messages: { role: string; content: unknown }[] }) =>
  body.messages.filter((m) => m.role === 'user')

const stripMark = (s: string) => s.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] /, '')

test('vision model: attach an image, send, wire carries text then image_url', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await expect(page.getByTestId('attach-btn')).toBeVisible()

  await page.getByTestId('attach-input').setInputFiles({
    name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(PNG_B64, 'base64'),
  })
  await expect(page.getByTestId('pending-attach')).toHaveCount(1)

  await page.getByTestId('composer-input').fill('What is this?')
  await page.getByTestId('send-btn').click()
  await expect(page.getByTestId('msg-assistant')).toContainText('What is this?"')

  const users = userMessages(await lastBody())
  expect(users).toHaveLength(1)
  expect(users[0].content).toEqual([
    { type: 'text', text: expect.stringContaining('What is this?') },
    { type: 'image_url', image_url: { url: PNG_URL } },
  ])
  await expect(page.getByTestId('msg-user').locator('img')).toHaveCount(1)
})

test('vision model: an image alone sends (no text part)', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await page.getByTestId('attach-input').setInputFiles({
    name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(PNG_B64, 'base64'),
  })
  await expect(page.getByTestId('pending-attach')).toHaveCount(1)
  await expect(page.getByTestId('send-btn')).toBeEnabled()
  await page.getByTestId('send-btn').click()
  // Wait for the streamed echo: the placeholder is visible instantly,
  // before the request even lands on the stub.
  await expect(page.getByTestId('msg-assistant')).toContainText('You said:')

  const users = userMessages(await lastBody())
  expect(users).toHaveLength(1)
  expect(users[0].content).toEqual([{ type: 'image_url', image_url: { url: PNG_URL } }])
})

test('text-only and architecture-less models hide the + button', async ({ page }) => {
  // Positive control first: visible on a vision model, so the hidden
  // assertions below cannot pass vacuously on a missing button.
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await expect(page.getByTestId('attach-btn')).toBeVisible()

  await page.getByTestId('model-trigger').click()
  await page.getByTestId('model-option-stub-text-model').click()
  await expect(page.getByTestId('attach-btn')).toBeHidden()

  await page.getByTestId('model-trigger').click()
  await page.getByTestId('model-option-stub-chat-model').click()
  await expect(page.getByTestId('attach-btn')).toBeHidden()
})

test('SVG is rasterized to a PNG image_url on the main user message', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await page.getByTestId('attach-input').setInputFiles({
    name: 'diagram.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(SVG_TEXT),
  })
  await expect(page.getByTestId('pending-attach')).toHaveCount(1)
  await page.getByTestId('composer-input').fill('describe it')
  await page.getByTestId('send-btn').click()
  await expect(page.getByTestId('msg-assistant')).toContainText('describe it"')

  const first = userMessages(await lastBody())
  expect(first).toHaveLength(1)
  expect(first[0].content).toEqual([
    { type: 'text', text: expect.stringContaining('describe it') },
    { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
  ])
  await expect(page.getByTestId('msg-user')).toHaveCount(1)
  await expect(page.getByTestId('msg-user').locator('img')).toHaveCount(1)

  // The rasterized data URL is stored verbatim, like a raster file.
  await page.getByTestId('composer-input').fill('second question')
  await page.getByTestId('send-btn').click()
  await expect(page.getByTestId('msg-assistant').last()).toContainText('second question"')
  const second = userMessages(await lastBody())
  expect(second).toHaveLength(2)
  expect(second[0].content).toEqual(first[0].content)
})

test('SVG rasterization fills transparent areas with opaque white', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await page.getByTestId('attach-input').setInputFiles({
    name: 'transparent.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(SVG_TRANSPARENT),
  })
  await expect(page.getByTestId('pending-attach')).toHaveCount(1)
  // Sample the rasterized PNG: vision encoders drop alpha (black
  // composite), so transparent areas must already be opaque white.
  const pixels = await page.evaluate(async () => {
    const src = document.querySelector('[data-testid="pending-attach"] img')!.getAttribute('src')!
    const img = new Image()
    const loaded = Promise.withResolvers<void>()
    img.onload = () => loaded.resolve()
    img.onerror = () => loaded.reject(new Error('pending image failed to load'))
    img.src = src
    await loaded.promise
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const corner = [...ctx.getImageData(0, 0, 1, 1).data]
    const center = [...ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data]
    return { corner, center }
  })
  expect(pixels.corner).toEqual([255, 255, 255, 255])
  expect(pixels.center).toEqual([51, 102, 153, 255])
})

test('SVG with no dimensions rasterizes at the browser default size, ratio kept', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await page.getByTestId('attach-input').setInputFiles({
    name: 'nodims.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(SVG_NO_DIMS),
  })
  await expect(page.getByTestId('pending-attach')).toHaveCount(1)
  // 300x150 default, long edge scaled to 1024: 1024x512, not a square.
  const pendingImg = page.locator('[data-testid="pending-attach"] img').first()
  await expect(pendingImg).toHaveJSProperty('naturalWidth', 1024)
  await expect(pendingImg).toHaveJSProperty('naturalHeight', 512)

  await page.getByTestId('composer-input').fill('describe it')
  await page.getByTestId('send-btn').click()
  await expect(page.getByTestId('msg-assistant')).toContainText('describe it"')
  const users = userMessages(await lastBody())
  expect(users).toHaveLength(1)
  expect(users[0].content).toEqual([
    { type: 'text', text: expect.stringContaining('describe it') },
    { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
  ])
  await expect(page.getByTestId('msg-user')).toHaveCount(1)
})

test('SVG with a single dimension rasterizes instead of being dropped', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await page.getByTestId('attach-input').setInputFiles({
    name: 'single.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(SVG_SINGLE_DIM),
  })
  await expect(page.getByTestId('pending-attach')).toHaveCount(1)
  await page.getByTestId('composer-input').fill('describe it')
  await page.getByTestId('send-btn').click()
  await expect(page.getByTestId('msg-assistant')).toContainText('describe it"')
  const users = userMessages(await lastBody())
  expect(users).toHaveLength(1)
  expect(users[0].content).toEqual([
    { type: 'text', text: expect.stringContaining('describe it') },
    { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
  ])
})

test('a non-SVG file is dropped, not sent as text', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await page.getByTestId('attach-input').setInputFiles({
    name: 'broken.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(SVG_INVALID),
  })
  // Conversion is async: give it a moment to fail and drop the file.
  await page.waitForTimeout(500)
  await expect(page.getByTestId('pending-attach')).toHaveCount(0)

  await page.getByTestId('composer-input').fill('hello')
  await page.getByTestId('send-btn').click()
  await expect(page.getByTestId('msg-assistant')).toContainText('hello"')
  const users = userMessages(await lastBody())
  expect(users).toHaveLength(1)
  expect(typeof users[0].content).toBe('string')
  expect(stripMark(String(users[0].content))).toBe('hello')
})

test('the same data URL rides every later request unchanged', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await page.getByTestId('attach-input').setInputFiles({
    name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(PNG_B64, 'base64'),
  })
  await page.getByTestId('composer-input').fill('first question')
  await page.getByTestId('send-btn').click()
  await expect(page.getByTestId('msg-assistant')).toContainText('first question"')
  const first = userMessages(await lastBody())

  await page.getByTestId('composer-input').fill('second question')
  await page.getByTestId('send-btn').click()
  await expect(page.getByTestId('msg-assistant').last()).toContainText('second question"')
  const second = userMessages(await lastBody())
  expect(second).toHaveLength(2)
  expect(second[0].content).toEqual(first[0].content)
})

test('pasting several images adds them all; removing drops one', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  // The paste handler consults the loaded model list — wait for it.
  await expect(page.getByTestId('attach-btn')).toBeVisible()
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.items.add(new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'a.png', { type: 'image/png' }))
    dt.items.add(new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'b.png', { type: 'image/png' }))
    document.querySelector('[data-testid="composer-input"]')!.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
    )
  })
  await expect(page.getByTestId('pending-attach')).toHaveCount(2)
  await page.getByTestId('pending-remove').first().click()
  await expect(page.getByTestId('pending-attach')).toHaveCount(1)
})

test('switching to a text-only model clears pending attachments', async ({ page }) => {
  await completeOnboarding(page, PORT, 'stub-vision-model')
  await page.getByTestId('attach-input').setInputFiles({
    name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(PNG_B64, 'base64'),
  })
  await expect(page.getByTestId('pending-attach')).toHaveCount(1)

  await page.getByTestId('model-trigger').click()
  await page.getByTestId('model-option-stub-text-model').click()
  await expect(page.getByTestId('pending-attach')).toHaveCount(0)
  await expect(page.getByTestId('attach-btn')).toBeHidden()
})
