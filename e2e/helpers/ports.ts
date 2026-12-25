// Per-worker ports for the e2e stubs and relays.
//
// Specs keep their historical base ports (8765–8800). Each Playwright
// worker shifts them by 100 × its parallel index, so two workers never
// share a stub or a relay, while tests inside one worker stay serial
// exactly as before. TEST_PARALLEL_INDEX is set by Playwright in every
// worker process (0 … workers-1, reused when a worker restarts), so the
// value is ready when a spec computes its module-level constants.
const SLOT = Number(process.env.TEST_PARALLEL_INDEX ?? 0)

export function workerPort(base: number): number {
  return base + SLOT * 100
}
