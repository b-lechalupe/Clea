// Sync V2— shared settings and services, pure.
//   node --test tests/shared-settings.test.ts
// Two stores: the DEVICE settings (kv "app", never synced as a whole) and
// the SHARED settings (kv "shared"), synced field by field:
//   * fields {v, ts}, last-write-wins on ts (a tie picks the larger value,
//     so both devices agree): language, chatModel, embeddingsModel,
//     chatKey (= the device's apiKey), webSearchMode, webSearchProvider,
//     webSearchKey, webSearchSelfKey;
//   * addresses per service (chat, embeddings, websearch): a union of
//     {addr, by, ts}, never removed by a merge; loopback addresses are never
//     contributed (a local test server must not leak to other devices);
//   * what stays on the device: the chosen addresses (endpointUrl,
//     embeddingsUrl, webSearch.url), onboarding, "don't ask again", and the
//     web-search consents — a mode this device has not accepted is not used
//     here until the human accepts it.
import test from 'node:test'
import assert from 'node:assert'
import {
  emptyShared,
  isLoopback,
  mergeShared,
  settingsFromShared,
  sharedFromSettings,
  type SharedSettings,
} from '../src/lib/sync/shared.ts'
import { defaultSettings, type Settings } from '../src/stores/settings.ts'

const device = (patch: Partial<Settings> = {}): Settings => ({
  ...structuredClone(defaultSettings),
  endpointUrl: 'http://192.168.1.20:12434',
  apiKey: 'sk-one',
  chatModel: 'qwen',
  language: 'fr',
  ...patch,
})

test('isLoopback: localhost, 127.0.0.0/8 and ::1, nothing else', () => {
  for (const a of ['http://localhost:12434', 'http://LOCALHOST', 'http://127.0.0.1:8080', 'http://127.3.2.1', 'http://[::1]:11434', 'localhost:12434'])
    assert.ok(isLoopback(a), a)
  for (const a of ['http://192.168.1.20:12434', 'https://llm.example.org', 'http://my-box.local:12434', 'http://100.64.0.3', ''])
    assert.ok(!isLoopback(a), a)
})

test('sharedFromSettings: a changed field gets the new ts, an unchanged one keeps its own', () => {
  const s1 = sharedFromSettings(emptyShared(), device(), 100, 'Laptop')
  assert.deepStrictEqual(s1.fields.language, { v: 'fr', ts: 100 })
  assert.deepStrictEqual(s1.fields.chatKey, { v: 'sk-one', ts: 100 })
  const s2 = sharedFromSettings(s1, device({ language: 'en' }), 200, 'Laptop')
  assert.deepStrictEqual(s2.fields.language, { v: 'en', ts: 200 })
  assert.deepStrictEqual(s2.fields.chatModel, { v: 'qwen', ts: 100 }, 'untouched')
})

test('sharedFromSettings: the addresses this device uses are contributed, loopback never', () => {
  const s = sharedFromSettings(emptyShared(), device({
    embeddingsUrl: 'http://localhost:8081',
    webSearch: { ...defaultSettings.webSearch, mode: 'self', url: 'http://search.lan:8888' },
  }), 100, 'Laptop')
  assert.deepStrictEqual(s.addresses.chat, [{ addr: 'http://192.168.1.20:12434', by: 'Laptop', ts: 100 }])
  assert.deepStrictEqual(s.addresses.embeddings, [], 'loopback stays here')
  assert.deepStrictEqual(s.addresses.websearch.map((a) => a.addr), ['http://search.lan:8888'])
  const local = sharedFromSettings(emptyShared(), device({ endpointUrl: 'http://127.0.0.1:12434' }), 100, 'Laptop')
  assert.deepStrictEqual(local.addresses.chat, [])
})

test('mergeShared: LWW per field, ties agree, addresses united; symmetric', () => {
  const a = sharedFromSettings(emptyShared(), device(), 100, 'Laptop')
  let b = sharedFromSettings(emptyShared(), device({ endpointUrl: 'http://box.tail:12434', apiKey: 'sk-two', language: 'en' }), 100, 'Phone')
  b = sharedFromSettings(b, device({ endpointUrl: 'http://box.tail:12434', apiKey: 'sk-two', language: 'en', chatModel: 'llama' }), 300, 'Phone')
  const ab = mergeShared(a, b)
  const ba = mergeShared(b, a)
  assert.deepStrictEqual(ab, ba, 'both devices hold the same shared settings')
  assert.strictEqual(ab.fields.chatModel?.v, 'llama', 'newer wins')
  assert.ok(['sk-one', 'sk-two'].includes(ab.fields.chatKey!.v as string), 'a tie picks one, the same on both')
  assert.deepStrictEqual(ab.addresses.chat.map((x) => x.addr).sort(), ['http://192.168.1.20:12434', 'http://box.tail:12434'])
  assert.deepStrictEqual(mergeShared(ab, a), ab, 'idempotent')
})

test('settingsFromShared: the shared values reach the device; its chosen addresses never change', () => {
  const peer: SharedSettings = sharedFromSettings(emptyShared(), device({
    endpointUrl: 'http://box.tail:12434', apiKey: 'sk-two', language: 'en', chatModel: 'llama', embeddingsModel: 'bge',
  }), 500, 'Phone')
  const mine = device({ skipDeleteConfirm: true, onboardingDone: true })
  const out = settingsFromShared(mine, peer)
  assert.strictEqual(out.language, 'en')
  assert.strictEqual(out.chatModel, 'llama')
  assert.strictEqual(out.embeddingsModel, 'bge')
  assert.strictEqual(out.apiKey, 'sk-two')
  assert.strictEqual(out.endpointUrl, 'http://192.168.1.20:12434', 'a working address is never changed')
  assert.strictEqual(out.skipDeleteConfirm, true)
  assert.strictEqual(out.onboardingDone, true)
})

test('web search: the mode and keys are shared, the consent and the address are not', () => {
  const peer = sharedFromSettings(emptyShared(), device({
    webSearch: { ...defaultSettings.webSearch, mode: 'provider', provider: 'perplexity', apiKey: 'pplx-1', accepted: ['provider'] },
  }), 500, 'Phone')
  const mine = device({ webSearch: { ...defaultSettings.webSearch, url: 'http://search.lan:8888', accepted: [] } })
  const out = settingsFromShared(mine, peer)
  assert.strictEqual(out.webSearch.mode, 'provider')
  assert.strictEqual(out.webSearch.apiKey, 'pplx-1')
  assert.deepStrictEqual(out.webSearch.accepted, [], 'consents stay on the device')
  assert.strictEqual(out.webSearch.url, 'http://search.lan:8888')
  assert.ok(!('accepted' in peer.fields), 'consents never enter the shared store')
})

test('a web search mode that arrived by sync is not used before this device accepted it', async () => {
  const { toSearchConfig } = await import('../src/lib/web/search.ts')
  const prefs = { ...defaultSettings.webSearch, mode: 'self' as const, url: 'http://search.lan:8888', accepted: [] }
  assert.deepStrictEqual(toSearchConfig(prefs), { mode: 'off' })
  assert.strictEqual(toSearchConfig({ ...prefs, accepted: ['self'] }).mode, 'self')
})

test('an empty value is never shared: a fresh device cannot erase a real key', () => {
  const fresh = sharedFromSettings(emptyShared(), device({ apiKey: '', chatModel: '' }), 900, 'New phone')
  assert.strictEqual(fresh.fields.chatKey, undefined)
  assert.strictEqual(fresh.fields.chatModel, undefined)
  const laptop = sharedFromSettings(emptyShared(), device(), 100, 'Laptop')
  assert.strictEqual(mergeShared(laptop, fresh).fields.chatKey?.v, 'sk-one')
  // Clearing a field later does not erase it elsewhere either.
  assert.deepStrictEqual(sharedFromSettings(laptop, device({ apiKey: '' }), 950, 'Laptop').fields.chatKey, { v: 'sk-one', ts: 100 })
})
