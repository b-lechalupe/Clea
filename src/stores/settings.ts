// Settings store (Pinia).
//
// Holds the application settings in reactive state and persists them to
// IndexedDB (via lib/db) on every change. This is the single source of
// truth for: endpoint addresses, API key, chosen models, UI language and
// the onboarding flag.
//
// Scope: app-level settings only. Per-project values (the project's model
// and system prompt) live in the projects table, owned by stores/projects.

import { defineStore } from 'pinia'
import { kvGet, kvSet } from '../lib/db.ts'
import { lang, type Lang } from '../lib/i18n.ts'
import { defaultDeviceName, getDeviceId, listPairings } from '../lib/sync/pairing.ts'
import { emptyShared, sharedFromSettings, type SharedSettings } from '../lib/sync/shared.ts'
import { defaultWebSearchPrefs, type WebSearchPrefs } from '../lib/web/search.ts'
import { defaultSyncSettings, legacySyncSettings, type SyncSettings } from '../lib/sync/servers.ts'

/** App-level settings, persisted as a single object under kv key "app".
 *
 *  MOST of it is a DEVICE store: the chosen addresses, the web
 *  search consents, onboarding, "don't ask again" never leave the device — a
 *  human consents here, and a working address is never changed. What IS
 *  shared (language, models, keys, search mode) is re-stamped into kv
 *  "shared" on every update and travels from there. */
export interface Settings {
  /** Main OpenAI-compatible endpoint, host + port, e.g. "http://localhost:12434". */
  endpointUrl: string
  /** Optional API key (empty string = none). */
  apiKey: string
  /** Optional separate embeddings endpoint URL (empty = same as main). */
  embeddingsUrl: string
  /** chat model id chosen at onboarding (a project can override it). */
  chatModel: string
  /** Embedding model id (empty = embeddings unavailable, lexical fallback later). */
  embeddingsModel: string
  /** uI language; also the language Clea's prompts are rendered in. */
  language: Lang
  /** true once the first-run settings gate was completed. */
  onboardingDone: boolean
  /** Conversation delete skips its confirmation modal ("Don't ask me again"). */
  skipDeleteConfirm: boolean
  /** the user's web search choices (both modes' fields). Mode,
   *  provider and keys are shared (kv "shared"); the ADDRESS and
   *  the accepted modes stay here. The layer's config is derived, see
   *  toSearchConfig. */
  webSearch: WebSearchPrefs
  /** This device's sync servers (relay / STUN / TURN), device-only:
   *  never shared by the sync itself (see lib/sync/servers.ts). */
  sync: SyncSettings
}

export const defaultSettings: Settings = {
  endpointUrl: '',
  apiKey: '',
  embeddingsUrl: '',
  chatModel: '',
  embeddingsModel: '',
  language: 'en',
  onboardingDone: false,
  skipDeleteConfirm: false,
  webSearch: { ...defaultWebSearchPrefs, accepted: [] },
  sync: { ...defaultSyncSettings },
}

export const useSettingsStore = defineStore('settings', {
  state: () => ({
    /** Whether settings have been loaded from disk (drives the boot screen). */
    loaded: false,
    settings: { ...defaultSettings },
  }),

  actions: {
    /** Load settings from IndexedDB on app start. Always resolves. */
    async init(): Promise<void> {
      try {
        const saved = await kvGet<Partial<Settings>>('app')
        if (saved) {
          this.settings = { ...defaultSettings, ...saved }
          // An old stored webSearch (the bare SearchConfig) merges
          // over the prefs defaults instead of clobbering them.
          this.settings.webSearch = { ...defaultSettings.webSearch, ...saved.webSearch }
          this.settings.sync = { ...defaultSettings.sync, ...saved.sync }
        }
        // No stored `sync` (a device from before the setting): a paired
        // one keeps the relay it used; never-paired / explicit Off stay off.
        if (!saved || saved.sync === undefined) {
          try {
            if (typeof location !== 'undefined' && (await listPairings()).length > 0)
              this.settings.sync = legacySyncSettings(location.protocol, location.host)
          } catch {
            /* keep the default: sync simply stays down */
          }
        }
      } catch {
        // Corrupt or unavailable DB: start with defaults rather than crash.
      }
      // Keep the reactive i18n language in sync with the saved setting.
      lang.value = this.settings.language
      this.loaded = true
    },

    /** Merge a partial update into state and persist the whole object. */
    async update(patch: Partial<Settings>): Promise<void> {
      Object.assign(this.settings, patch)
      if (patch.language) lang.value = patch.language
      let app: Settings | undefined
      try {
        // IndexedDB cannot structured-clone a reactive Pinia proxy
        // (DataCloneError) — the JSON round-trip also detaches the nested
        // webSearch object, which a plain spread would keep proxied.
        app = JSON.parse(JSON.stringify(this.settings)) as Settings
        await kvSet('app', app)
      } catch (err) {
        // Persistence failure is non-fatal; state stays in memory.
        console.error('[clea] failed to persist settings:', err)
      }
      // The shared half of the settings: the fields that changed
      // are re-stamped, the rest keep theirs, and this device's non-loopback
      // addresses join the list. A failure here costs the next sync its
      // update — never the save the user just made.
      if (!app) return
      try {
        const prev = await kvGet<SharedSettings>('shared')
        const name = defaultDeviceName(await getDeviceId())
        await kvSet('shared', sharedFromSettings(prev ?? emptyShared(), app, Date.now(), name))
      } catch (err) {
        console.error('[clea] failed to share settings:', err)
      }
    },
  },
})
