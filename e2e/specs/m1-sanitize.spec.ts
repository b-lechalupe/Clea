// Rendered model output must not make a single network request:
// the audit payload (5 elements that fired requests through DOMPurify's
// default config) is saved as a wiki note — rendered through the same
// MarkdownView as chat bubbles — and the page is watched for any
// request to the attacker host. Plus a positive control: plain Markdown
// and the codeblock card's copy icon (the only allowed svg) survive.
//
// Run with the dev server: npm run dev, then npm run test:e2e.

import { test, expect, type ChildProcess } from '@playwright/test'
import { startStub, completeOnboarding } from '../helpers/stub'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8770)

let stub: ChildProcess

test.beforeAll(async () => {
  stub = await startStub(PORT)
})

test.afterAll(() => stub?.kill())

// The payload of markup that fires requests, plus a markdown image.
const PAYLOAD = [
  '**bold** and a code card:',
  '',
  '```',
  'ls -la',
  '```',
  '',
  '<div style="background-image:url(http://evil.test/style)">styled</div>',
  '<video poster="http://evil.test/poster"></video>',
  '<audio src="http://evil.test/audio" preload=auto></audio>',
  '<picture><source srcset="http://evil.test/srcset"></picture>',
  '<input type=image src="http://evil.test/input">',
  '![pic](http://evil.test/markdown)',
].join('\n')

test('rendered note makes no request to the attacker host', async ({ page }) => {
  const hits: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('evil.test')) hits.push(r.url())
  })

  await completeOnboarding(page, PORT)
  await page.getByTestId('open-wiki').click()
  await page.getByTestId('wiki-new').click()
  await page.getByTestId('wiki-title-input').fill('Payload')
  await page.getByTestId('wiki-content-input').fill(PAYLOAD)
  await page.getByTestId('wiki-save').click()

  const doc = page.getByTestId('wiki-doc')
  await expect(doc).toContainText('styled')

  // Allowlist, not nuke: plain Markdown renders…
  await expect(doc.locator('.markdown strong')).toHaveText('bold')
  // …and the copy icon — the only svg the sanitizer admits — survives.
  await expect(doc.locator('.cb-copy svg')).toHaveCount(1)

  // Give Chromium a beat to fire any pending loads (poster, preload,
  // srcset…): nothing may go out.
  await page.waitForTimeout(1000)
  expect(hits).toEqual([])
})
