// The signaling relay is a public-ish component: it must not
// accept any claimed device id, and it must have limits. Raw `ws`
// clients talk to tools/signal/index.mjs directly; the app is not
// involved.

import { test, expect, type ChildProcess } from '@playwright/test'
import { WebSocket } from 'ws'
import { startRelay } from '../helpers/relay'
import { workerPort } from '../helpers/ports'

const PORT = workerPort(8799)

let relay: ChildProcess

test.beforeAll(async () => {
  relay = await startRelay(PORT)
})
test.afterAll(() => relay?.kill())

function connect(origin?: string, extraHeaders: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...extraHeaders }
    if (origin) headers.Origin = origin
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers })
    ws.on('open', () => resolve(ws))
    ws.on('error', reject)
  })
}

/** Same, against a given port (per-test relays). */
function connectTo(port: number, extraHeaders: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: extraHeaders })
    ws.on('open', () => resolve(ws))
    ws.on('error', reject)
  })
}

const send = (ws: WebSocket, obj: unknown) => ws.send(JSON.stringify(obj))

function collect(ws: WebSocket): unknown[] {
  const seen: unknown[] = []
  ws.on('message', (buf) => seen.push(JSON.parse(buf.toString())))
  return seen
}

function until(ws: WebSocket, predicate: (m: any) => boolean): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no matching message in 3s')), 3000)
    ws.on('message', (buf) => {
      const m = JSON.parse(buf.toString())
      if (predicate(m)) {
        clearTimeout(timer)
        resolve(m)
      }
    })
  })
}

test('a second socket cannot steal a device id (P2-1)', async () => {
  const owner = await connect()
  send(owner, { type: 'presence', deviceId: 'dev-a', rooms: ['room-1'] })
  const roster = await until(owner, (m) => m.type === 'presence' && m.room === 'room-1')
  expect(roster.devices).toEqual(['dev-a'])

  const attacker = await connect()
  const heard = collect(attacker)
  // Try to take the id: kick dev-a out of its rooms, then join room-2.
  send(attacker, { type: 'presence', deviceId: 'dev-a', rooms: [] })
  send(attacker, { type: 'presence', deviceId: 'dev-a', rooms: ['room-2'] })
  send(attacker, { type: 'call', deviceId: 'dev-a', to: 'dev-a', sessionId: 'x' })

  // The owner is still the owner: its next heartbeat reports room-1.
  send(owner, { type: 'presence', deviceId: 'dev-a', rooms: ['room-1'] })
  const again = await until(owner, (m) => m.type === 'presence' && m.room === 'room-1')
  expect(again.devices).toEqual(['dev-a'])
  // The attacker is told why, once, and closed — never registered.
  await expect.poll(() => heard).toEqual([{ type: 'error', reason: 'device-id-taken' }])
  await expect.poll(() => attacker.readyState).toBe(WebSocket.CLOSED)

  owner.close()
  attacker.close()
})

test('the relay answers the app origin and refuses another (P2-1)', async () => {
  // Same host as the relay = the app's own deployment.
  const ok = await connect('http://127.0.0.1:5173')
  send(ok, { type: 'presence', deviceId: 'dev-ok', rooms: ['r'] })
  await until(ok, (m) => m.type === 'presence')
  ok.close()

  const closed = await new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Origin: 'https://evil.example.com' } })
    ws.on('close', (code) => resolve(code))
    ws.on('error', reject)
  })
  expect(closed).toBe(1008)
})

test('an oversized payload closes the connection (P2-1)', async () => {
  const ws = await connect()
  const code = new Promise<number>((resolve) => ws.on('close', resolve))
  send(ws, { type: 'presence', deviceId: 'fat', rooms: ['r'], payload: 'x'.repeat(300_000) })
  expect(await code).toBe(1009)
})

test('a flooding socket is throttled, not served (P2-1)', async () => {
  const ws = await connect()
  const heard = collect(ws)
  for (let i = 0; i < 200; i++) send(ws, { type: 'presence', deviceId: 'flood', rooms: ['r'] })
  await new Promise((r) => setTimeout(r, 300))
  // 200 heartbeats in a fraction of a second, but the token bucket lets
  // ~20 replies through per second.
  expect(heard.length).toBeLessThanOrEqual(25)

  // After the bucket refills, the same socket works normally again.
  await new Promise((r) => setTimeout(r, 1200))
  send(ws, { type: 'presence', deviceId: 'flood', rooms: ['r'] })
  await until(ws, (m) => m.type === 'presence')
  ws.close()
})

// The limits themselves used to be the DoS: one socket could claim an
// unlimited number of device ids (filling MAX_DEVICES and locking everyone
// out with "relay full"), and every room change re-broadcasted every room.
test('one socket registers exactly one device id', async () => {
  const ws = await connect()
  const heard = collect(ws)
  send(ws, { type: 'presence', deviceId: 'dev-one', rooms: ['room-a3'] })
  await until(ws, (m) => m.type === 'presence' && m.room === 'room-a3')
  for (let i = 0; i < 20; i++) send(ws, { type: 'presence', deviceId: `ghost-${i}`, rooms: ['room-a3'] })
  await new Promise((r) => setTimeout(r, 300))
  const roster = heard.filter((m) => m.type === 'presence').at(-1)
  expect(roster.devices).toEqual(['dev-one']) // no ghost ever landed
  ws.close()
})

test('a device moving rooms only refreshes the rooms it touched', async () => {
  const neighbor = await connect()
  send(neighbor, { type: 'presence', deviceId: 'dev-n', rooms: ['room-n'] })
  await until(neighbor, (m) => m.type === 'presence' && m.room === 'room-n')
  const heard = collect(neighbor) // from now on

  const mover = await connect()
  for (let i = 0; i < 12; i++) send(mover, { type: 'presence', deviceId: 'dev-m', rooms: [`room-m${i}`] })
  await new Promise((r) => setTimeout(r, 400))

  // room-n's membership never changed, so the neighbour is left alone — the
  // old relay resent every room's roster on every one of those messages.
  expect(heard).toHaveLength(0)
  neighbor.close()
  mover.close()
})

test('one address cannot open more than 16 sockets', async () => {
  const sockets = []
  const codes = []
  for (let i = 0; i < 20; i++) {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`)
    ws.on('error', () => {}) // the refused ones may error before closing
    ws.on('close', (code) => codes.push(code))
    sockets.push(ws)
  }
  await new Promise((r) => setTimeout(r, 500))
  const stillOpen = sockets.filter((ws) => ws.readyState === WebSocket.OPEN)
  expect(stillOpen.length).toBeLessThanOrEqual(16)
  expect(codes).toContain(1013) // 'too many sockets from this address'
  stillOpen.forEach((ws) => ws.close())
})

// Behind the reverse proxy, remoteAddress is the proxy for every
// user. The per-IP cap must count the address the proxy forwards… but
// only behind the explicit opt-in, or anyone could pick their own IP.
test('X-Forwarded-For is ignored without SIGNAL_TRUST_PROXY', async () => {
  const sockets = []
  const codes = []
  for (let i = 0; i < 17; i++) {
    // 17 sockets, each claiming a DIFFERENT forwarded address: without the
    // flag they all count against the one real address (127.0.0.1).
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { 'X-Forwarded-For': `10.0.0.${i}` } })
    ws.on('error', () => {})
    ws.on('close', (code) => codes.push(code))
    sockets.push(ws)
  }
  await new Promise((r) => setTimeout(r, 500))
  expect(codes).toContain(1013) // the 17th was refused despite its "fresh" IP
  sockets.forEach((ws) => ws.close())
})

test('with SIGNAL_TRUST_PROXY, forwarded addresses count separately', async () => {
  const port = workerPort(8798)
  const relay = await startRelay(port, { SIGNAL_TRUST_PROXY: '1' })
  try {
    const open = (ip: string) => new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'X-Forwarded-For': ip } })
      ws.on('open', () => resolve(ws))
      ws.on('error', reject)
    })
    // 16 sockets from the SAME forwarded address fill its budget…
    const same = []
    const codes: number[] = []
    for (let i = 0; i < 16; i++) same.push(await open('203.0.113.7'))
    // …the 17th from that address is refused…
    const refused = new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'X-Forwarded-For': '203.0.113.7' } })
      ws.on('error', () => {})
      ws.on('close', (code) => resolve(code))
    })
    // …but an address that only has ONE socket is counted separately and
    // stays open (the multi-user relay case behind a shared proxy).
    const other = await open('198.51.100.9')
    await new Promise((r) => setTimeout(r, 300))
    expect(await refused).toBe(1013)
    expect(other.readyState).toBe(WebSocket.OPEN)
    same.forEach((ws) => ws.close())
    other.close()
  } finally {
    relay.kill()
  }
})

// A socket that lingers after its presence expired (iOS suspends
// sockets without closing them) must not remove, on its late close, the
// registration a newer socket re-claimed in the meantime.
test('a late close cannot remove a device a newer socket re-claimed', async () => {
  const port = workerPort(8797)
  const relay = await startRelay(port, { SIGNAL_PRESENCE_TTL: '800' })
  try {
    const ws1 = await connectTo(port)
    send(ws1, { type: 'presence', deviceId: 'dev-phone', rooms: ['room-a8'] })
    await until(ws1, (m) => m.type === 'presence')

    // The phone is backgrounded: no heartbeat, presence ages past the TTL.
    await new Promise((r) => setTimeout(r, 1_200))

    // It comes back on a NEW socket and re-claims the same device id.
    const ws2 = await connectTo(port)
    send(ws2, { type: 'presence', deviceId: 'dev-phone', rooms: ['room-a8'] })
    await until(ws2, (m) => m.type === 'presence' && m.devices.includes('dev-phone'))

    // The old socket finally closes (TCP timeout): the fresh
    // registration must survive.
    ws1.close()
    await new Promise((r) => setTimeout(r, 300))
    send(ws2, { type: 'presence', deviceId: 'dev-phone', rooms: ['room-a8'] })
    const roster = await until(ws2, (m) => m.type === 'presence' && m.room === 'room-a8')
    expect(roster.devices).toContain('dev-phone')
    ws2.close()
  } finally {
    relay.kill()
  }
})

// The relay only checked "length <= 64": a bare string in `rooms`
// became a set of single characters, and any junk string was a device id.
test('a presence payload is validated before it is trusted', async () => {
  const ws = await connect()
  const heard = collect(ws)
  send(ws, { type: 'presence', deviceId: 'ok-id', rooms: 'not-an-array' })
  send(ws, { type: 'presence', deviceId: 'ok id/../', rooms: ['r'] })
  send(ws, { type: 'presence', deviceId: 'ok-id', rooms: ['x'.repeat(200)] })
  await new Promise((r) => setTimeout(r, 300))
  expect(heard).toHaveLength(0)

  // the same socket works normally with a sane payload
  send(ws, { type: 'presence', deviceId: 'ok-id', rooms: ['room-p3'] })
  const roster = await until(ws, (m) => m.type === 'presence' && m.room === 'room-p3')
  expect(roster.devices).toEqual(['ok-id'])
  ws.close()
})


// The app and its relay are one deployment, but behind a proxy that
// does not forward Host, the Host header is the internal 127.0.0.1 and
// every browser gets refused (1008). With SIGNAL_TRUST_PROXY the
// forwarded host counts.
test('a proxied Origin is accepted only when the proxy is trusted', async () => {
  const port = workerPort(8796)
  // The relay refuses with a 1008 close frame right after the handshake;
  // "still OPEN 200 ms later" is the accepted case (a client-initiated
  // close is not a reliable signal, the server need not echo it).
  const tryOrigin = (headers: Record<string, string>) => new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers })
    ws.on('open', () => setTimeout(() => resolve(ws.readyState === WebSocket.OPEN ? 'open' : 'closed'), 200))
    ws.on('close', (code) => resolve(String(code)))
    ws.on('error', reject)
  })
  const origin = { Origin: 'https://app.example.com', 'X-Forwarded-Host': 'app.example.com' }

  const plain = await startRelay(port)
  try {
    expect(await tryOrigin(origin)).toBe('1008') // Host is 127.0.0.1, Origin is not
  } finally {
    plain.kill()
  }

  const proxied = await startRelay(port, { SIGNAL_TRUST_PROXY: '1' })
  try {
    expect(await tryOrigin(origin)).toBe('open') // forwarded host matches the Origin
  } finally {
    proxied.kill()
  }
})
