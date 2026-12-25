// Sync servers — the device's own choice of relay / STUN / TURN,
// resolved into the URLs the orchestrator connects to.
//
// Pure: no Dexie, no Pinia, no DOM, so tests can call it from Node (what
// depends on the page's address comes in as a parameter). The choice itself lives in
// Settings.sync (kv "app", device-only): it is never shared by the
// sync, because the sync needs the relay to work in the first place.
// A QR carries it instead (pairing.ts, v3), so a fresh device never
// has to type a server address.
//
// Modes:
//   * off     — no servers at all; the resident service stays down.
//   * managed — Clea's own VPS (clea.space-pancake.net), for the
//               signaling relay and for STUN/TURN. An explicit
//               opt-in: the flow line names the host.
//   * self    — the addresses the user typed, verbatim. Empty STUN
//               means host candidates only; empty TURN means no TURN
//               fallback. Empty relay is invalid (nothing to connect
//               to), so the UI gates the QR on it.

export type SyncMode = 'off' | 'managed' | 'self'

export interface SyncSettings {
  mode: SyncMode
  /** Full ws:// or wss:// URL, self mode only. */
  relayUrl: string
  /** Single stun: (or stuns:) URL, self mode only; '' = host-only. */
  stunUrl: string
  /** Single turn: (or turns:) URL, self mode only; '' = no TURN. */
  turnUrl: string
  /** Modes whose disclosure was accepted (not a setting: stored
   *  at once, so a Cancel does not ask for it again). */
  accepted: ('self' | 'managed')[]
}

export const defaultSyncSettings: SyncSettings = {
  mode: 'off',
  relayUrl: '',
  stunUrl: '',
  turnUrl: '',
  accepted: [],
}

/** The sync choice of a device paired before Settings.sync existed:
 *  self-hosted, through `/signal` on the app's own address — the relay
 *  it used — and Clea's own STUN and TURN (the ones it used, without
 *  which two networks never meet). Only a paired device migrates; a
 *  never-paired one (and an explicit Off, which has a stored `sync`)
 *  stays off. */
export function legacySyncSettings(protocol: string, host: string): SyncSettings {
  return {
    mode: 'self',
    relayUrl: `${protocol === 'https:' ? 'wss:' : 'ws:'}//${host}/signal`,
    stunUrl: MANAGED_STUN_URL,
    turnUrl: `turn:${MANAGED_HOST}:3478`,
    accepted: ['self'],
  }
}

/** Clea's own sync host (managed mode). */
export const MANAGED_HOST = 'clea.space-pancake.net'
export const MANAGED_STUN_URL = `stun:${MANAGED_HOST}:3478`
/** One TURN URL per transport: the browser rejects a single URL
 *  carrying both transports. */
export const MANAGED_TURN_URLS = [
  `turn:${MANAGED_HOST}:3478?transport=udp`,
  `turn:${MANAGED_HOST}:3478?transport=tcp`,
]

export interface ResolvedSyncServers {
  mode: SyncMode
  /** null in off mode; the relay to connect to otherwise. */
  signalUrl: string | null
  stunUrls: string[]
  turnUrls: string[]
}

/** A self TURN URL without ?transport= expands to one URL per
 *  transport (coturn answers on the same port for both). An explicit
 *  ?transport= is honoured as-is. */
export function expandTurnUrl(url: string): string[] {
  const trimmed = url.trim()
  if (!trimmed) return []
  if (/[?&]transport=/.test(trimmed)) return [trimmed]
  const sep = trimmed.includes('?') ? '&' : '?'
  return [`${trimmed}${sep}transport=udp`, `${trimmed}${sep}transport=tcp`]
}

export function resolveSyncServers(settings: SyncSettings): ResolvedSyncServers {
  if (settings.mode === 'managed') {
    // The server is ours and speaks TLS: the page's own scheme (a build
    // served over plain HTTP on a LAN) has no say in it.
    return {
      mode: 'managed',
      signalUrl: `wss://${MANAGED_HOST}/signal`,
      stunUrls: [MANAGED_STUN_URL],
      turnUrls: [...MANAGED_TURN_URLS],
    }
  }
  if (settings.mode === 'self') {
    return {
      mode: 'self',
      signalUrl: settings.relayUrl.trim() || null,
      stunUrls: settings.stunUrl.trim() ? [settings.stunUrl.trim()] : [],
      turnUrls: expandTurnUrl(settings.turnUrl),
    }
  }
  return { mode: 'off', signalUrl: null, stunUrls: [], turnUrls: [] }
}

/** Which field is malformed, if any. Only self mode has fields to
 *  check; managed/off ignore them. STUN and TURN may stay empty
 *  (host-only / no fallback), the relay may not. */
export function validateSyncSettings(settings: SyncSettings): Partial<Record<'relayUrl' | 'stunUrl' | 'turnUrl', true>> {
  const errors: Partial<Record<'relayUrl' | 'stunUrl' | 'turnUrl', true>> = {}
  if (settings.mode !== 'self') return errors
  const relay = settings.relayUrl.trim()
  if (!relay) {
    errors.relayUrl = true
  } else {
    try {
      const u = new URL(relay)
      if ((u.protocol !== 'ws:' && u.protocol !== 'wss:') || !u.hostname) errors.relayUrl = true
    } catch {
      errors.relayUrl = true
    }
  }
  if (settings.stunUrl.trim() && !/^stun[s]?:\S+$/.test(settings.stunUrl.trim())) errors.stunUrl = true
  if (settings.turnUrl.trim() && !/^turn[s]?:\S+$/.test(settings.turnUrl.trim())) errors.turnUrl = true
  return errors
}

/** The QR form of a sync choice: managed carries only the mode (the
 *  relay is derived from the managed host, never a typed URL); self
 *  carries the addresses verbatim. */
export interface QrSyncConfig {
  mode: 'managed' | 'self'
  relayUrl?: string
  stunUrl?: string
  turnUrl?: string
}

export function qrSyncConfig(settings: SyncSettings): QrSyncConfig | undefined {
  if (settings.mode === 'managed') return { mode: 'managed' }
  if (settings.mode === 'self') {
    return {
      mode: 'self',
      relayUrl: settings.relayUrl.trim(),
      stunUrl: settings.stunUrl.trim(),
      turnUrl: settings.turnUrl.trim(),
    }
  }
  return undefined
}

/** Adopt a QR's sync choice unconditionally: the scanned device takes
 *  the base's servers exactly (managed clears the typed fields). */
export function adoptQrSync(qr: QrSyncConfig): SyncSettings {
  if (qr.mode === 'managed') return { ...defaultSyncSettings, mode: 'managed' }
  return {
    mode: 'self',
    relayUrl: qr.relayUrl ?? '',
    stunUrl: qr.stunUrl ?? '',
    turnUrl: qr.turnUrl ?? '',
    accepted: [],
  }
}
