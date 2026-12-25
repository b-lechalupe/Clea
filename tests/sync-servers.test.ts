// Sync servers — resolution, validation, QR conversion.
//   node --test tests/sync-servers.test.ts
// Managed is Clea's VPS for signaling + STUN + TURN; self is the
// user's addresses verbatim (empty STUN/TURN allowed, relay not);
// off resolves to nothing. QR carries managed as a bare mode and
// self as addresses, adopted unconditionally.
import test from 'node:test'
import assert from 'node:assert'
import {
  adoptQrSync,
  defaultSyncSettings,
  expandTurnUrl,
  legacySyncSettings,
  MANAGED_HOST,
  MANAGED_STUN_URL,
  MANAGED_TURN_URLS,
  qrSyncConfig,
  resolveSyncServers,
  validateSyncSettings,
} from '../src/lib/sync/servers.ts'
import { makeQrPayload, parseQrPayload } from '../src/lib/sync/pairing.ts'

const PSK = 'a'.repeat(64)
const ROOM = 'b'.repeat(32)

test('off resolves to no servers', () => {
  assert.deepEqual(resolveSyncServers(defaultSyncSettings), {
    mode: 'off', signalUrl: null, stunUrls: [], turnUrls: [],
  })
})

test('managed uses the Clea VPS for signaling, STUN and TURN', () => {
  const r = resolveSyncServers({ mode: 'managed', relayUrl: '', stunUrl: '', turnUrl: '' })
  assert.equal(r.signalUrl, `wss://${MANAGED_HOST}/signal`)
  assert.deepEqual(r.stunUrls, [MANAGED_STUN_URL])
  assert.deepEqual(r.turnUrls, MANAGED_TURN_URLS)
})

test('self uses the typed addresses; empty STUN/TURN stay empty', () => {
  const r = resolveSyncServers(
    { mode: 'self', relayUrl: 'wss://relay.home:1443', stunUrl: '', turnUrl: '' },
  )
  assert.equal(r.signalUrl, 'wss://relay.home:1443')
  assert.deepEqual(r.stunUrls, [])
  assert.deepEqual(r.turnUrls, [])
})

test('a device paired before the setting keeps its relay, and Clea\'s STUN and TURN', () => {
  assert.deepEqual(resolveSyncServers(legacySyncSettings('https:', 'app.home')), {
    mode: 'self', signalUrl: 'wss://app.home/signal', stunUrls: [MANAGED_STUN_URL], turnUrls: MANAGED_TURN_URLS,
  })
})

test('a bare self TURN URL expands to udp + tcp', () => {
  assert.deepEqual(expandTurnUrl('turn:turn.home:3478'), [
    'turn:turn.home:3478?transport=udp',
    'turn:turn.home:3478?transport=tcp',
  ])
  assert.deepEqual(expandTurnUrl('turn:turn.home:3478?foo=1'), [
    'turn:turn.home:3478?foo=1&transport=udp',
    'turn:turn.home:3478?foo=1&transport=tcp',
  ])
  assert.deepEqual(expandTurnUrl('turn:turn.home:3478?transport=tcp'), ['turn:turn.home:3478?transport=tcp'])
  assert.deepEqual(expandTurnUrl('  '), [])
})

test('validation: only self has fields; relay required, STUN/TURN optional but schemed', () => {
  assert.deepEqual(validateSyncSettings({ mode: 'managed', relayUrl: 'junk', stunUrl: 'junk', turnUrl: 'junk' }), {})
  assert.deepEqual(
    validateSyncSettings({ mode: 'self', relayUrl: '', stunUrl: '', turnUrl: '' }),
    { relayUrl: true },
  )
  assert.deepEqual(
    validateSyncSettings({ mode: 'self', relayUrl: 'relay.home:1443', stunUrl: 'http://x', turnUrl: 'udp:x' }),
    { relayUrl: true, stunUrl: true, turnUrl: true },
  )
  assert.deepEqual(
    validateSyncSettings({
      mode: 'self', relayUrl: 'ws://127.0.0.1:8790', stunUrl: 'stuns:stun.home:5349', turnUrl: 'turns:turn.home:5349',
    }),
    {},
  )
})

test('validation: a relay is ws:// or wss://, nothing else', () => {
  const errors = (relayUrl: string) => validateSyncSettings({ mode: 'self', relayUrl, stunUrl: '', turnUrl: '', accepted: [] })
  for (const ok of ['ws://127.0.0.1:8790', 'wss://relay.home', 'wss://relay.home:1443/signal', '  wss://relay.home  '])
    assert.deepEqual(errors(ok), {}, ok)
  for (const bad of ['https://relay.home', 'http://relay.home', 'ftp://relay.home', 'stun:relay.home', 'relay.home', 'wss://'])
    assert.deepEqual(errors(bad), { relayUrl: true }, bad)
})

test('QR: managed carries only the mode, self carries the addresses, off carries nothing', () => {
  assert.deepEqual(qrSyncConfig({ mode: 'managed', relayUrl: 'ignored', stunUrl: '', turnUrl: '' }), { mode: 'managed' })
  assert.deepEqual(
    qrSyncConfig({ mode: 'self', relayUrl: 'wss://relay.home:1443', stunUrl: 'stun:stun.home:3478', turnUrl: 'turn:turn.home:3478' }),
    { mode: 'self', relayUrl: 'wss://relay.home:1443', stunUrl: 'stun:stun.home:3478', turnUrl: 'turn:turn.home:3478' },
  )
  assert.equal(qrSyncConfig(defaultSyncSettings), undefined)
})

test('QR: adoption is unconditional — managed clears typed fields, self takes the base addresses', () => {
  assert.deepEqual(adoptQrSync({ mode: 'managed' }), { ...defaultSyncSettings, mode: 'managed' })
  assert.deepEqual(
    adoptQrSync({ mode: 'self', relayUrl: 'wss://relay.home:1443', stunUrl: '', turnUrl: 'turn:turn.home:3478' }),
    { mode: 'self', relayUrl: 'wss://relay.home:1443', stunUrl: '', turnUrl: 'turn:turn.home:3478', accepted: [] },
  )
})

test('QR payload v3 round-trips; v2 and malformed sync blocks are rejected', () => {
  const payload = makeQrPayload('dev-1', 'Clea-1111', PSK, ROOM, {
    mode: 'self', relayUrl: 'wss://relay.home:1443', stunUrl: 'stun:stun.home:3478', turnUrl: '',
  })
  const parsed = parseQrPayload(payload)
  assert.equal(parsed?.v, 3)
  assert.equal(parsed?.sync?.relayUrl, 'wss://relay.home:1443')
  assert.equal(parseQrPayload(JSON.stringify({ v: 2, deviceId: 'd', name: 'n', psk: PSK, room: ROOM })), null)
  assert.equal(
    parseQrPayload(JSON.stringify({ v: 3, deviceId: 'd', name: 'n', psk: PSK, room: ROOM, sync: { mode: 'self' } })),
    null,
  )
  assert.equal(
    parseQrPayload(JSON.stringify({ v: 3, deviceId: 'd', name: 'n', psk: PSK, room: ROOM, sync: { mode: 'off' } })),
    null,
  )
})
