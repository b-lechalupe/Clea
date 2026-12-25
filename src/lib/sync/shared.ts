// Sync V2 — the shared settings and services. Pure:
// no Dexie, no store, no clock — time comes from the caller.
//
// ONE split decides everything here, and it is about WHO owns the value:
//
//   * SHARED (kv "shared") travels over the paired channel, field by field,
//     each carrying the ts of the change that set it. Same value everywhere,
//     last write wins: the language, the models, the keys, the web search
//     choices — and the list of addresses devices proved working.
//   * DEVICE (kv "app") never leaves the device: WHICH address it uses, the
//     web search consents, onboarding, "don't ask again". A human consents on
//     a device, so that consent cannot arrive by sync; and a working address
//     is never changed under the person who is using it.
//
// Merge rules (both devices run the merge in OPPOSITE directions, so every
// tie must have one deterministic winner):
//   * a field: the larger ts; a tie takes the larger JSON of the value;
//   * an address: the union by addr, the newest entry, a tie the larger `by`
//     — never removed by a merge, only by the user;
//   * order: fields in FIELD order, addresses sorted by addr, so two devices
//     serialize the same store identically (that is what keeps an equal
//     settings pair off the wire).
//
// Loopback addresses are never contributed: a local test server must not
// leak to other devices.

import type { Lang } from '../i18n.ts'
import type { WebSearchPrefs } from '../web/search.ts'
import type { Settings } from '../../stores/settings.ts'

/** The synced settings fields, in the order every store serializes them. */
export type FieldName =
  | 'language'
  | 'chatModel'
  | 'embeddingsModel'
  | 'chatKey'
  | 'webSearchMode'
  | 'webSearchProvider'
  | 'webSearchKey'
  | 'webSearchSelfKey'

/** The three services an address belongs to (a KEY belongs to a service). */
export type ServiceName = 'chat' | 'embeddings' | 'websearch'

const SERVICES: ServiceName[] = ['chat', 'embeddings', 'websearch']

/** One synced value and when it was last written (LWW). */
export interface Stamp<T> {
  v: T
  ts: number
}

/** One known address of a service, and the device that contributed it. */
export interface SharedAddress {
  addr: string
  by: string
  ts: number
}

/** kv "shared": what every paired device agrees on. */
export interface SharedSettings {
  fields: Partial<Record<FieldName, Stamp<string>>>
  addresses: Record<ServiceName, SharedAddress[]>
}

/** The empty store: no field, no address. A device that never saved one. */
export const emptyShared = (): SharedSettings => ({
  fields: {},
  addresses: { chat: [], embeddings: [], websearch: [] },
})

/** Where a shared field comes from in this device's settings. */
const FIELDS: [FieldName, (s: Settings) => string][] = [
  ['language', (s) => s.language],
  ['chatModel', (s) => s.chatModel],
  ['embeddingsModel', (s) => s.embeddingsModel],
  ['chatKey', (s) => s.apiKey],
  ['webSearchMode', (s) => s.webSearch.mode],
  ['webSearchProvider', (s) => s.webSearch.provider],
  ['webSearchKey', (s) => s.webSearch.apiKey],
  ['webSearchSelfKey', (s) => s.webSearch.selfKey],
]

/** The address this device uses for a service (empty = none). */
const addressOf = (service: ServiceName, s: Settings): string =>
  service === 'chat' ? s.endpointUrl : service === 'embeddings' ? s.embeddingsUrl : s.webSearch.url

/** The host of a URL, brackets kept for IPv6, lower-cased, port dropped. */
const bareHost = (addr: string): string => {
  const rest = addr.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0]
  return (rest.startsWith('[') ? rest.slice(1, rest.indexOf(']')) : rest.split(':')[0]).toLowerCase()
}

/** Is this an address of the device itself? `localhost`, 127.0.0.0/8 and
 *  `::1` — never shared, so a local test server stays here. */
export function isLoopback(addr: string): boolean {
  const host = bareHost(addr)
  return host === 'localhost' || host === '::1' || host.startsWith('127.')
}

const byAddr = (a: SharedAddress, b: SharedAddress): number => (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0)

/** What this device contributes on top of `prev`: every field it changed is
 *  re-stamped `now`, the fields it did not touch keep their own stamp (so an
 *  old field never outlives a newer one on the peer), and the addresses it
 *  uses are added once — an address already listed keeps the entry it has. */
export function sharedFromSettings(
  prev: SharedSettings,
  settings: Settings,
  now: number,
  deviceName: string,
): SharedSettings {
  const fields: Partial<Record<FieldName, Stamp<string>>> = {}
  for (const [name, get] of FIELDS) {
    const v = get(settings)
    const had = prev.fields[name]
    // An empty value is nothing to share: a fresh device (or a cleared
    // field) must never erase a real key or model on the other devices.
    if (!v) {
      if (had) fields[name] = had
      continue
    }
    fields[name] = had && had.v === v ? had : { v, ts: now }
  }
  const addresses = {} as SharedSettings['addresses']
  for (const service of SERVICES) {
    const known = prev.addresses[service] ?? []
    const addr = addressOf(service, settings).trim()
    const mine = addr && !isLoopback(addr) && !known.some((a) => a.addr === addr)
      ? [...known, { addr, by: deviceName, ts: now }]
      : known
    addresses[service] = [...mine].sort(byAddr)
  }
  return { fields, addresses }
}

/** The two devices' stores, converged: both hold exactly this afterwards,
 *  whatever order they merge in, and merging it with either input again
 *  changes nothing. */
export function mergeShared(a: SharedSettings, b: SharedSettings): SharedSettings {
  const fields: Partial<Record<FieldName, Stamp<string>>> = {}
  for (const [name] of FIELDS) {
    const l = a.fields[name]
    const p = b.fields[name]
    if (!l || !p) {
      // One side never wrote this field: it travels as it is.
      const only = l ?? p
      if (only) fields[name] = only
      continue
    }
    // A tie on ts is decided by the value, the same way on both sides.
    else if (p.ts > l.ts || (p.ts === l.ts && JSON.stringify(p.v) > JSON.stringify(l.v))) fields[name] = p
    else fields[name] = l
  }
  const addresses = {} as SharedSettings['addresses']
  for (const service of SERVICES) {
    const best = new Map<string, SharedAddress>()
    for (const list of [a.addresses[service] ?? [], b.addresses[service] ?? []]) {
      for (const entry of list) {
        const had = best.get(entry.addr)
        if (!had || entry.ts > had.ts || (entry.ts === had.ts && entry.by > had.by)) best.set(entry.addr, entry)
      }
    }
    addresses[service] = [...best.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([, e]) => e)
  }
  return { fields, addresses }
}

/** This device's settings, patched with what the peer shared. Only the
 *  shared fields move: the chosen addresses, the web search consents,
 *  onboarding and "don't ask again" stay exactly as this device has them. */
export function settingsFromShared(deviceSettings: Settings, shared?: SharedSettings): Settings {
  const out: Settings = { ...deviceSettings, webSearch: { ...deviceSettings.webSearch } }
  const take = (name: FieldName, apply: (v: string) => void): void => {
    const v = shared?.fields[name]?.v
    if (v !== undefined) apply(v)
  }
  take('language', (v) => { out.language = v as Lang })
  take('chatModel', (v) => { out.chatModel = v })
  take('embeddingsModel', (v) => { out.embeddingsModel = v })
  take('chatKey', (v) => { out.apiKey = v })
  take('webSearchMode', (v) => { out.webSearch.mode = v as WebSearchPrefs['mode'] })
  take('webSearchProvider', (v) => { out.webSearch.provider = v })
  take('webSearchKey', (v) => { out.webSearch.apiKey = v })
  take('webSearchSelfKey', (v) => { out.webSearch.selfKey = v })
  return out
}
