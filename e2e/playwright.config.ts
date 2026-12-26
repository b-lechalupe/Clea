// Playwright configuration for the e2e smoke tests.
//
// - Uses the *system* headless Chromium (no browser download): the
//   executablePath below points at the installed binary.
// - The dev server (npm run dev) must be running on 127.0.0.1:5173.
//   Run it in another terminal, then: npm run test:e2e
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './specs',
  // 60s: a loaded dev machine can make page.goto alone take longer than
  // 30s (observed flakes on parallel work) without any app regression.
  timeout: 60_000,
  // Tests run in parallel, inside files too: every test gets its own
  // browser context (own IndexedDB), and every worker shifts the stub and
  // relay ports by 100 (e2e/helpers/ports.ts), so workers share nothing
  // but the dev server. Inside one worker, tests stay serial as before.
  // 3 workers: about 4 min and 2.8 GB on a laptop. 4 is faster, but the CPU
  // load makes m4-autoscroll-fast ("follows the whole stream") fail.
  fullyParallel: true,
  workers: 3,
  // Load flakes: under 3 workers + the dev server, a different test
  // flakes on almost every full run (all pass in isolation). Retry on
  // CI only — locally a failure should stay loud.
  retries: process.env.CI ? 2 : 0,
  // The specs talk to the real dev server. Locally it is usually already
  // running (npm run dev) and reused; on CI this starts it.
  webServer: {
    command: 'npm run dev',
    url: 'http://127.0.0.1:5173',
    reuseExistingServer: true,
    timeout: 30_000,
  },
  use: {
    baseURL: 'http://127.0.0.1:5173',
    headless: true,
    // Reduced motion: the app's own reduced-motion
    // CSS (style.css) makes every animation and transition instant, so
    // Playwright never waits for a moving element, and settle()
    // (helpers/settle.ts) returns at once. Tests assert end states.
    reducedMotion: 'reduce',
    launchOptions: {
      // System Chromium by default; CHROMIUM=/path/to/browser overrides it
      // for machines where the binary lives elsewhere.
      // On CI there is no system Chromium: fall back to the one
      // `npx playwright install chromium` downloaded.
      executablePath: process.env.CHROMIUM ?? (process.env.CI ? undefined : '/usr/bin/chromium'),
      // --no-sandbox: we run as a regular user in a dev environment;
      // keeps the stub context hermetic.
      args: ['--no-sandbox'],
    },
  },
})
