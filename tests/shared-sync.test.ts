// Sync V2— shared settings through the whole sync path
// (merge, session, apply, store), on fake-indexeddb.
//   node --test tests/shared-sync.test.ts
//   * SyncState carries `settings?: SharedSettings` (kv "shared");
//   * merge: changeset.settings = the merged shared settings when they
//     differ from this device's, absent otherwise;
//   * the session sends them only when the `settings` kind differs;
//   * applyV2 writes kv "shared" and patches kv "app" (language, models,
//     keys, web search mode) — never this device's chosen addresses, nor
//     its consents; with a Pinia, the settings store and the UI language
//     follow;
//   * the settings store keeps kv "shared" current on every update (each
//     changed field stamped, this device's non-loopback addresses added);
//   * captureV2 reads kv "shared".
import 'fake-indexeddb/auto'
import test from 'node:test'
import assert from 'node:assert'
import { createPinia, setActivePinia } from 'pinia'
import { db, kvGet, kvSet } from '../src/lib/db.ts'
import { applyV2 } from '../src/lib/sync/apply-v2.ts'
import { captureV2 } from '../src/lib/sync/capture-v2.ts'
import { merge, type SyncState } from '../src/lib/sync/merge-v2.ts'
import { createLoopbackPair, identityCodec, runSessionV2 } from '../src/lib/sync/protocol-v2.ts'
import { emptyShared, sharedFromSettings, type SharedSettings } from '../src/lib/sync/shared.ts'
import { defaultSettings, useSettingsStore, type Settings } from '../src/stores/settings.ts'
import { lang } from '../src/lib/i18n.ts'

const opts = { now: 1_000_000 }
const base = (): SyncState => ({ projects: [], conversations: [], messages: [], wiki: [], wikiRevisions: [], tombstones: {} })
const device = (patch: Partial<Settings> = {}): Settings => ({
  ...structuredClone(defaultSettings), endpointUrl: 'http://192.168.1.20:12434', apiKey: 'sk-one', chatModel: 'qwen', language: 'fr', ...patch,
})
const shared = (patch: Partial<Settings>, ts: number, by = 'Laptop'): SharedSettings =>
  sharedFromSettings(emptyShared(), device(patch), ts, by)

test('merge: the merged shared settings when they differ, nothing when equal', () => {
  const a = { ...base(), settings: shared({}, 100) }
  const b = { ...base(), settings: shared({ language: 'en' }, 200, 'Phone') }
  const { changeset } = merge(a, b, opts)
  assert.strictEqual(changeset.settings?.fields.language?.v, 'en')
  assert.strictEqual(merge(a, structuredClone(a), opts).changeset.settings, undefined)
  assert.strictEqual(merge(a, base(), opts).changeset.settings, undefined, 'a peer without shared settings changes nothing')
})

test('session: shared settings travel when they differ, the fast path holds when equal', async () => {
  const run = async (a: SyncState, b: SyncState) => {
    const [ca, cb] = createLoopbackPair()
    return Promise.all([
      runSessionV2(a, ca, { deviceId: 'A' }, { codec: identityCodec }),
      runSessionV2(b, cb, { deviceId: 'B' }, { codec: identityCodec }),
    ])
  }
  const a = { ...base(), settings: shared({}, 100) }
  const [ra] = await run(a, { ...base(), settings: shared({ language: 'en' }, 200, 'Phone') })
  assert.strictEqual(ra.peer.settings?.fields.language?.v, 'en')
  const [same] = await run(a, structuredClone(a))
  assert.strictEqual(same.peer.settings, undefined)
  assert.ok(same.stats.bytesOut < 1024)
})

test('apply: kv "shared" merged, kv "app" patched, the chosen address and the consents kept', async () => {
  await kvSet('app', device({ onboardingDone: true, webSearch: { ...defaultSettings.webSearch, url: 'http://search.lan', accepted: ['self'] } }))
  await kvSet('shared', shared({}, 100))
  await applyV2({ ...base(), settings: shared({ language: 'en', apiKey: 'sk-two', endpointUrl: 'http://box.tail:12434' }, 200, 'Phone') }, opts)
  const app = (await kvGet<Settings>('app'))!
  assert.strictEqual(app.language, 'en')
  assert.strictEqual(app.apiKey, 'sk-two')
  assert.strictEqual(app.endpointUrl, 'http://192.168.1.20:12434')
  assert.strictEqual(app.onboardingDone, true)
  assert.deepStrictEqual(app.webSearch.accepted, ['self'])
  assert.strictEqual(app.webSearch.url, 'http://search.lan')
  const kv = (await kvGet<SharedSettings>('shared'))!
  assert.deepStrictEqual(kv.addresses.chat.map((x) => x.addr).sort(), ['http://192.168.1.20:12434', 'http://box.tail:12434'])
})

test('apply with a Pinia: the settings store and the UI language follow', async () => {
  setActivePinia(createPinia())
  await kvSet('app', device())
  await kvSet('shared', shared({}, 100))
  const store = useSettingsStore()
  await store.init()
  lang.value = 'fr'
  await applyV2({ ...base(), settings: shared({ language: 'en' }, 300, 'Phone') }, opts)
  assert.strictEqual(store.settings.language, 'en')
  assert.strictEqual(lang.value, 'en')
})

test('the settings store keeps kv "shared" current; captureV2 reads it', async () => {
  setActivePinia(createPinia())
  await kvSet('app', device())
  await db.kv.delete('shared')
  const store = useSettingsStore()
  await store.init()
  await store.update({ chatModel: 'llama', endpointUrl: 'http://127.0.0.1:9999' })
  const kv = (await kvGet<SharedSettings>('shared'))!
  assert.strictEqual(kv.fields.chatModel?.v, 'llama')
  assert.ok(kv.fields.chatModel!.ts > 0)
  assert.ok(!kv.addresses.chat.some((x) => x.addr.includes('127.0.0.1')), 'loopback never contributed')
  assert.deepStrictEqual((await captureV2()).settings, kv)
})
