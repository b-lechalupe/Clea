// A relay that never leaves the page: window.WebSocket is replaced, so a
// spec can pick Managed or type wss://relay.home without a request going
// to the production server or to the DNS. For everything a real relay
// must do, use startRelay (relay.ts).
//
// `hold` keeps new sockets in CONNECTING until releaseRelay(): the only
// way to act on the settings WHILE the service is connecting.
// Vite's own socket (hot reload) is left alone.
import type { Page } from '@playwright/test'

interface FakeSocket { url: string; readyState: number; open(): void; fail(): void }
type FakeWindow = Window & { __relay: { hold: boolean; sockets: FakeSocket[] } }

/** Call before the first page.goto(). */
export async function fakeRelay(page: Page, opts: { hold?: boolean } = {}): Promise<void> {
  await page.addInitScript((hold) => {
    const Real = window.WebSocket
    const state = { hold, sockets: [] as FakeSocket[] }
    ;(window as unknown as FakeWindow).__relay = state
    class Fake {
      readyState = 0
      onopen: (() => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((ev: { data: string }) => void) | null = null
      constructor(public url: string) {
        state.sockets.push(this)
        if (!state.hold) setTimeout(() => this.open(), 0)
      }
      open(): void {
        if (this.readyState !== 0) return // closed while it was connecting
        this.readyState = 1
        this.onopen?.()
      }
      fail(): void {
        if (this.readyState !== 0) return
        this.readyState = 3
        this.onerror?.()
        this.onclose?.()
      }
      send(): void { /* nobody listens */ }
      close(): void {
        if (this.readyState === 3) return
        this.readyState = 3
        setTimeout(() => this.onclose?.(), 0)
      }
    }
    const Patched = function (url: string | URL, protocols?: string | string[]) {
      return String(protocols ?? '').startsWith('vite') ? new Real(url, protocols) : new Fake(String(url))
    }
    window.WebSocket = Object.assign(Patched, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }) as unknown as typeof WebSocket
  }, opts.hold ?? false)
}

/** Open what was held; later sockets open by themselves. */
export async function releaseRelay(page: Page): Promise<void> {
  await page.evaluate(() => {
    const r = (window as unknown as FakeWindow).__relay
    r.hold = false
    r.sockets.forEach((s) => s.open())
  })
}

/** Refuse what was held, as an unreachable relay does; later sockets open. */
export async function failRelay(page: Page): Promise<void> {
  await page.evaluate(() => {
    const r = (window as unknown as FakeWindow).__relay
    r.hold = false
    r.sockets.forEach((s) => s.fail())
  })
}

/** Every relay address the page tried since it loaded. */
export function triedRelays(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as FakeWindow).__relay.sockets.map((s) => s.url))
}

/** The relays the page is connected to, or still trying to reach. */
export function liveRelays(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as FakeWindow).__relay.sockets.filter((s) => s.readyState < 2).map((s) => s.url))
}

/** The relays the page is connected to right now. */
export function openRelays(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as FakeWindow).__relay.sockets.filter((s) => s.readyState === 1).map((s) => s.url))
}
