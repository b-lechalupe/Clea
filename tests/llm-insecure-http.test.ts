// Insecure-HTTP warning: loopback is exempt and silent, any other plain
// HTTP address from an HTTPS page warns (never blocks). The user owns
// the risk — Tailscale and LAN addresses are legitimate setups.
import test from 'node:test'
import assert from 'node:assert'
import { isInsecureHttpFromHttps } from '../src/lib/llm.ts'

test('loopback is exempt from the warning', () => {
  for (const base of ['http://localhost:12434', 'localhost:12434', 'http://127.0.0.1:8080', 'http://127.5.6.7:8080', 'http://[::1]:8080', 'http://app.localhost:8080']) {
    assert.equal(isInsecureHttpFromHttps(base, 'https:'), false, base)
  }
})

test('non-loopback plain HTTP from HTTPS warns', () => {
  for (const base of ['http://100.64.1.2:12434', 'http://192.168.1.20:12434', 'http://10.0.0.5', 'http://box.tail:12434', 'box.tail:12434']) {
    assert.equal(isInsecureHttpFromHttps(base, 'https:'), true, base)
  }
})

test('no warning for HTTPS endpoints or HTTP pages', () => {
  assert.equal(isInsecureHttpFromHttps('https://192.168.1.20:12434', 'https:'), false)
  assert.equal(isInsecureHttpFromHttps('http://192.168.1.20:12434', 'http:'), false)
  assert.equal(isInsecureHttpFromHttps('', 'https:'), false)
})

// The settings UI calls this while the user types (v-if on every
// keystroke), so it must be total: a half-entered address — the
// placeholder's own "http://" prefix, a space, a stray bracket — must
// never throw, and an unparseable address is simply not warnable.
test('malformed input never throws and never warns', () => {
  for (const base of ['http://', 'https://', 'http://a b', 'local host:12434', 'http://[bad', 'http://x:y:z', '   ']) {
    assert.equal(isInsecureHttpFromHttps(base, 'https:'), false, base)
  }
})
