<!--
  The settings panel after the first run — the settings shell.
  A drawer over the chat: 860 px wide from the right on a desktop, the
  whole screen on a phone (<=720px). Six sections in three nav groups,
  each with a one-line status read from the real state; a desktop opens
  on General, a phone on the list with a section sliding over it.

  The frame around it — the scrim, the shell, Escape and the phone's Back,
  the closing question, the footer ("Back to chat" while nothing changed,
  else Cancel and Save) — is SettingsFrame.vue, shared with the project
  settings. The form itself is shared with the first-run gate through
  composables/useSettingsForm; the section contents are the ones that
  already exist, restyled in a later unit.
-->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { t, tf, plural, lang, locale } from '../lib/i18n'
import { hostOf } from '../lib/url'
import { theme, applyTheme, type Theme } from '../lib/theme'
import { buildBaseUrl, isInsecureHttpFromHttps, listModels } from '../lib/llm'
import { db, kvGet } from '../lib/db'
import type { SharedAddress, SharedSettings } from '../lib/sync/shared'
import { toSearchConfig, type WebSearchPrefs } from '../lib/web/search'
import { useMediaQuery } from '../lib/useMediaQuery'
import { openLayer, closeLayer } from '../lib/backStack'
import { toast } from '../lib/toast'
import { useSettingsStore } from '../stores/settings'
import { useSettingsForm } from '../composables/useSettingsForm'
import {
  getDeviceId, defaultDeviceName, newPairingSecret, newRoomId, makeQrPayload, renderQr,
  setPendingSecret, decodeQrFrame, savePairing, listPairings, removePairing,
} from '../lib/sync/pairing'
import type { PairingRow } from '../lib/db'
import { syncStatus, syncNow, readSyncLog, applySyncConfig, type SyncLogEntry } from '../lib/sync/orchestrator'
import { qrSyncConfig, adoptQrSync, validateSyncSettings, MANAGED_HOST, type SyncSettings } from '../lib/sync/servers'
import { exportBackup, importBackup, downloadText } from '../lib/backup'
import ModalDialog from './ModalDialog.vue'
import DisclosureFacts from './DisclosureFacts.vue'
import SettingsFrame from './SettingsFrame.vue'
import WebSearchCard from './WebSearchCard.vue'
import FlowLine from './FlowLine.vue'
import Group from './Group.vue'
import Row from './Row.vue'
import ChoiceField from './ChoiceField.vue'
import Segments from './Segments.vue'
import Icon from './Icon.vue'

const emit = defineEmits<{ (e: 'close'): void }>()

const store = useSettingsStore()
const isMobile = useMediaQuery('(max-width: 720px)')
// No request of its own here: nothing goes to an address the human typed
// before Save — Save checks it with the key, and this panel
// loads the SAVED server's model list itself (loadModels below).
const {
  form, canSave, save: saveForm, foundModels, chatModels, embeddingModels,
} = useSettingsForm({ autoProbe: false })

// --- General -----------------------------------------------------------------
// The three fields of the section, Save-bound like the rest of the panel.
// The theme is the exception that previews: it goes on <html> at once
// (the mockup re-renders it) and baseTheme puts it back on Cancel.
const baseTheme = theme.value
const gen = reactive({
  language: store.settings.language,
  theme: theme.value,
  skipDeleteConfirm: store.settings.skipDeleteConfirm,
})
/** The two languages, in the mockup's order (a language names itself in
 *  its own language, whichever the UI speaks). */
const LANGS = [
  { value: 'fr', label: t('lang.name.fr') },
  { value: 'en', label: t('lang.name.en') },
]
/** The appearances: computed, their names follow the UI language. */
const THEMES = computed(() => [
  { value: 'day', label: t('theme.light') },
  { value: 'night', label: t('theme.dark') },
])
const langName = (v: string) => LANGS.find((l) => l.value === v)?.label ?? v
const themeName = (v: string) => THEMES.value.find((x) => x.value === v)?.label ?? v

/** Picking an appearance previews it (Save keeps it, Cancel undoes it). */
function pickTheme(v: string): void {
  const next: Theme = v === 'night' ? 'night' : 'day'
  gen.theme = next
  applyTheme(next)
}

// --- Model -------------------------------------------------------------------
// The self-hosted pane only: the managed provider does not exist in the web
// runtime. The ADDRESS is this device's own, the KEY is shared. No address in
// the list is ever probed — Save is the moment the key goes to
// an address, and Clea then checks it serves the chat model; a warning
// asks whether to keep the typed settings anyway.
const keyShown = ref(false)
/** The address this device could not reach ('' = it can). */
const failedAddr = ref('')
/** The addresses the OTHER devices shared (kv "shared"); mine filtered out. */
const known = ref<SharedAddress[]>([])
/** Same, for the embeddings service. */
const knownEmb = ref<SharedAddress[]>([])
/** null = nobody touched the list: it follows the rule (open when this device
 *  cannot reach its server, or has none. */
const knOpen = ref<boolean | null>(null)
const knEl = ref<HTMLDetailsElement | null>(null)
const knShown = computed(() => knOpen.value ?? (failedAddr.value !== '' || !base.endpointUrl.trim()))
/** Once the human opens or closes it, the rule stops deciding. */
function onKnToggle(): void {
  knOpen.value = knEl.value?.open ?? null
}

/** "What leaves → to whom": the own server, or what is missing / unreachable. */
const flow = computed(() => {
  const v = form.endpointUrl.trim()
  if (!v) return { dot: 'warn' as const, warn: true, text: t('settings.model.needAddr') }
  if (failedAddr.value && v === failedAddr.value)
    return { dot: 'warn' as const, warn: true, text: tf('settings.model.unreachable', { host: hostOf(v) }) }
  return { dot: 'own' as const, warn: false, text: '' }
})

/** The red card, only when the list has an address to pick instead. */
const downShown = computed(
  () => failedAddr.value !== '' && form.endpointUrl.trim() === failedAddr.value && known.value.length > 0,
)

const knDevs = computed(() => [...new Set(known.value.map((a) => a.by))].join(', '))
const knSummary = computed(() =>
  tf(known.value.length > 1 ? 'settings.model.known.many' : 'settings.model.known.one', {
    n: known.value.length,
    devs: knDevs.value,
  }),
)

async function refreshKnown(): Promise<void> {
  const shared = await kvGet<SharedSettings>('shared')
  const mine = defaultDeviceName(await getDeviceId())
  const others = (list: SharedAddress[]) => list.filter((a) => a.by !== mine)
  known.value = others(shared?.addresses.chat ?? [])
  knownEmb.value = others(shared?.addresses.embeddings ?? [])
}

/** Plain-HTTP (non-loopback) address from an HTTPS page: warn, never block. */
function insecureHttpWarn(value: string): boolean {
  return typeof window !== 'undefined' && isInsecureHttpFromHttps(value, window.location.protocol)
}

/** "Use": fills the field, sends nothing — the key only goes on Save. */
function useAddress(addr: string, field: 'endpointUrl' | 'embeddingsUrl' = 'endpointUrl'): void {
  form[field] = addr
  toast(t('settings.model.filled'))
}

// --- the Models group --------------------------------------------------------
// The list is the SAVED server's (fetched when the panel opened); a typed
// address is never asked anything before Save.
const hasList = computed(() => foundModels.value.length > 0)
const embModel = computed(() => form.embeddingsModel.trim())
/** The saved server does not serve the wiki model — keywords here, and
 *  the model is never swapped for another one. */
const embedAbsent = computed(
  () => hasList.value && embModel.value !== '' && !foundModels.value.some((m) => m.id === embModel.value),
)
const wikiStatus = computed(() => {
  if (!embModel.value) return t('settings.wiki.lex')
  return embedAbsent.value ? tf('settings.wiki.lexHere', { model: embModel.value }) : tf('settings.wiki.semantic', { model: embModel.value })
})
const modelHint = computed(() => (hasList.value ? '' : t('settings.model.noListPrefix')) + t('settings.model.hint'))

/** The SAVED server's list, which the two fields need — asked when the panel
 *  opens and by the refresh button, never to a typed address. A failure means
 *  this device cannot reach it: the flow line and the red card say so. */
async function loadModels(announce = false): Promise<void> {
  failedAddr.value = ''
  const url = base.endpointUrl.trim()
  if (!url) {
    if (announce) toast(t('settings.model.noList'))
    return
  }
  try {
    foundModels.value = await listModels(buildBaseUrl(url), form.apiKey.trim())
  } catch {
    failedAddr.value = url
    return
  }
  if (!announce) return
  const n = chatModels.value.length
  toast(n ? plural(n, 'settings.model.found.one', 'settings.model.found.many') : t('settings.model.noList'))
}

/** One changed address to verify on Save. */
interface AddrCheck {
  field: 'endpointUrl' | 'embeddingsUrl'
  to: string
  from: string
  model: string
}
/** The save check: 'run' waits on the server, 'warn' asks the human
 *  whether to keep the typed settings anyway. */
const check = ref<
  | ({ phase: 'run' } & AddrCheck)
  | ({ phase: 'warn'; kind: 'absent' | 'unreachable' } & AddrCheck)
  | null
>(null)
/** The checks still to run for the Save in flight (chat, then embeddings),
 *  and the index of the next one; a 'warn' pauses the run until the human
 *  confirms or cancels. */
let pendingChecks: AddrCheck[] = []
let pendingIndex = 0
/** The model a checked address was actually seen serving ('' = none yet). */
let reachedModel = ''

/** Verify a changed address WITH the key: it must serve `model`.
 *  'absent' = the server answered but does not serve the model;
 *  'unreachable' = no answer with our key. */
async function checkAddress(c: AddrCheck): Promise<'served' | 'absent' | 'unreachable'> {
  check.value = { phase: 'run', ...c }
  let served = false
  try {
    served = (await listModels(buildBaseUrl(c.to), form.apiKey.trim())).some((m) => m.id === c.model)
  } catch {
    check.value = { phase: 'warn', kind: 'unreachable', ...c }
    return 'unreachable'
  }
  if (!served) {
    check.value = { phase: 'warn', kind: 'absent', ...c }
    return 'absent'
  }
  check.value = null
  return 'served'
}

/** Run the pending checks in order. A 'served' check advances; a warning
 *  pauses here until confirmCheck() resumes or cancelCheck() aborts. */
async function runPendingChecks(): Promise<void> {
  while (pendingIndex < pendingChecks.length) {
    const c = pendingChecks[pendingIndex++]
    const outcome = await checkAddress(c)
    if (outcome === 'served') reachedModel = c.model
    else return
  }
  await saveAll()
  if (reachedModel) toast(tf('settings.model.reached', { model: reachedModel }))
}

/** "Confirm anyway": keep the typed settings and carry on with the Save. */
async function confirmCheck(): Promise<void> {
  check.value = null
  await runPendingChecks()
}

/** Cancel: put this field back where it was and drop the whole Save —
 *  the other edits stay in the form, unsaved. */
function cancelCheck(): void {
  const c = check.value
  if (c?.phase === 'warn') form[c.field] = c.from
  check.value = null
  pendingChecks = []
}

// --- Web ---------------------------------------------------------------------
// the card edits a working copy owned by this panel:
// save writes it, Cancel drops it. Its consent (`accepted`) is the
// exception — the card stores it at once, so it is never a change.
const webBase: WebSearchPrefs = { ...store.settings.webSearch, accepted: [...store.settings.webSearch.accepted] }
const web = ref<WebSearchPrefs>({ ...webBase, accepted: [...webBase.accepted] })
/** The card's own edits; `accepted` is left out on purpose — the consent is
 *  stored at once and is not a setting. */
const webDirty = computed(
  () =>
    web.value.mode !== webBase.mode ||
    web.value.provider !== webBase.provider ||
    web.value.apiKey !== webBase.apiKey ||
    web.value.url !== webBase.url ||
    web.value.selfKey !== webBase.selfKey,
)

// --- sections ---------------------------------------------------------------
type SecKey = 'general' | 'model' | 'web' | 'sync' | 'data' | 'privacy'
/** Three groups, in the mockup's order. */
const GROUPS: SecKey[][] = [['general', 'model'], ['web', 'sync'], ['data', 'privacy']]
const secLabel: Record<SecKey, () => string> = {
  general: () => t('settings.sec.general'),
  model: () => t('settings.sec.model'),
  web: () => t('settings.sec.web'),
  sync: () => t('settings.sec.sync'),
  data: () => t('settings.sec.data'),
  privacy: () => t('settings.sec.privacy'),
}
/** A desktop opens on General; on the phone nothing is open until an item
 *  is tapped (`secOpen`), the list stays drawn behind. */
const cur = ref<SecKey>('general')
const secOpen = ref(false)
const pane = ref<HTMLElement | null>(null)
const navTitle = ref<HTMLElement | null>(null)
const secTitle = ref<HTMLElement | null>(null)
const navItems = ref<Partial<Record<SecKey, HTMLElement | null>>>({})

watch(cur, (k) => {
  pane.value?.scrollTo({ top: 0 })
  if (k === 'data') void refreshData() // the counts are read from the DB when the section opens
  if (k === 'model') void refreshKnown() // the other devices' addresses, read when the section opens
})

/** Phone: a section is a level of its own — Back comes back to the list. */
let secBackToken = -1
function goSec(k: SecKey): void {
  cur.value = k
  if (!isMobile.value || secOpen.value) return
  secOpen.value = true
  secBackToken = openLayer(() => toHome())
  void nextTick(() => secTitle.value?.focus({ preventScroll: true }))
}
function toHome(): void {
  secOpen.value = false
  if (secBackToken >= 0) { closeLayer(secBackToken); secBackToken = -1 }
  navItems.value[cur.value]?.focus({ preventScroll: true })
}

// --- the footer: saved vs unsaved -------------------------------------------
// Dirty = a Save-bound field differs from what the store (or the theme)
// held when the panel opened. Everything else is immediate (pairing,
// export/import) and never marks the panel dirty.
const base = { ...form }
// Sync servers: a Save-bound draft like the rest of the panel.
// Device-only (see lib/sync/servers.ts): Save persists it and hands
// it to the service; a scanned QR adopts the base's instead.
const syncDraft = reactive<SyncSettings>({ ...store.settings.sync })
// Reactive: openPairQr updates it in place (no draft change), and
// `dirty` must re-evaluate when it does.
const baseSync = reactive<SyncSettings>({ ...store.settings.sync })
const syncErrors = computed(() => validateSyncSettings(syncDraft))
const syncReady = computed(() => syncDraft.mode === 'managed' || (syncDraft.mode === 'self' && Object.keys(syncErrors.value).length === 0))
const SYNC_MODES = computed(() => [
  { value: 'off', label: t('sync.mode.off') },
  { value: 'self', label: t('sync.mode.self') },
  { value: 'managed', label: t('sync.mode.managed') },
])
// The disclosure (mockup, WebSearchCard pattern): a mode the user
// has not yet accepted asks first — the draft keeps the old mode
// until "Turn on"; "Not now" changes nothing. Off and already-
// accepted modes switch at once. The flow's Details reopens the
// same facts for reading.
const syncPending = ref<{ mode: 'self' | 'managed'; review: boolean } | null>(null)
function chooseSyncMode(v: string): void {
  if (v === syncDraft.mode) return
  syncPending.value = null
  if (v === 'off') { syncDraft.mode = 'off'; return }
  const mode = v as 'self' | 'managed'
  if (syncDraft.accepted.includes(mode)) { syncDraft.mode = mode; return }
  syncPending.value = { mode, review: false }
}
function openSyncReview(): void {
  if (syncDraft.mode !== 'self' && syncDraft.mode !== 'managed') return
  syncPending.value = { mode: syncDraft.mode, review: true }
}
function confirmSyncPending(): void {
  if (!syncPending.value) return
  const { mode, review } = syncPending.value
  syncPending.value = null
  if (review) return // the phone sheet's single button only closes
  acceptSyncMode(mode)
}
/** The consent is NOT part of Save: it goes to the store at once —
 *  `accepted` only, never the mode or an address — and to the draft,
 *  so a Cancel does not ask for it again. */
function acceptSyncMode(mode: 'self' | 'managed'): void {
  const accepted = store.settings.sync.accepted.includes(mode)
    ? store.settings.sync.accepted
    : [...store.settings.sync.accepted, mode]
  void store.update({ sync: { ...store.settings.sync, accepted } })
  syncDraft.accepted = syncDraft.accepted.includes(mode) ? syncDraft.accepted : [...syncDraft.accepted, mode]
  syncDraft.mode = mode
}
function cancelSyncPending(): void {
  syncPending.value = null
}
const syncDisc = ref<InstanceType<typeof DisclosureFacts> | null>(null)
watch(syncPending, (p) => {
  if (p && !isMobile.value) void nextTick(() => syncDisc.value?.focusTitle())
})
const dirty = computed(
  () =>
    form.endpointUrl !== base.endpointUrl ||
    form.apiKey !== base.apiKey ||
    form.embeddingsUrl !== base.embeddingsUrl ||
    form.chatModel !== base.chatModel ||
    form.embeddingsModel !== base.embeddingsModel ||
    gen.language !== store.settings.language ||
    gen.theme !== baseTheme ||
    gen.skipDeleteConfirm !== store.settings.skipDeleteConfirm ||
    syncDraft.mode !== baseSync.mode ||
    syncDraft.relayUrl !== baseSync.relayUrl ||
    syncDraft.stunUrl !== baseSync.stunUrl ||
    syncDraft.turnUrl !== baseSync.turnUrl ||
    webDirty.value,
)

/** The save itself: the theme is already applied and remembered
 *  (lib/theme); the General fields ride along with the connection ones. */
async function saveAll(): Promise<void> {
  await saveForm({
    language: gen.language,
    skipDeleteConfirm: gen.skipDeleteConfirm,
    webSearch: { ...web.value, accepted: [...web.value.accepted] },
    sync: { ...syncDraft },
  })
  // The service restarts on the new servers (or stops, on off).
  applySyncConfig(syncDraft)
  toast(t('settings.saved'))
  emit('close')
}
async function save(): Promise<void> {
  // Format-only check (no network probe): a malformed self address
  // would silently kill the sync, so Save refuses it and stays open.
  if (Object.keys(syncErrors.value).length > 0) {
    toast(t('sync.invalid'))
    return
  }
  const chatTo = form.endpointUrl.trim()
  const chatFrom = base.endpointUrl.trim()
  const embTo = form.embeddingsUrl.trim()
  const embFrom = base.embeddingsUrl.trim()
  // A changed address is checked with the key first — the chat one, then
  // the embeddings one. A warning pauses the Save on its modal: confirm
  // keeps the typed settings, cancel puts the field back and drops it.
  // No model set, nothing to verify (the embeddings field with no model).
  const checks: AddrCheck[] = []
  if (chatTo && chatTo !== chatFrom)
    checks.push({ field: 'endpointUrl', to: chatTo, from: chatFrom, model: form.chatModel.trim() })
  if (embTo && embTo !== embFrom && form.embeddingsModel.trim())
    checks.push({ field: 'embeddingsUrl', to: embTo, from: embFrom, model: form.embeddingsModel.trim() })
  pendingChecks = checks
  pendingIndex = 0
  reachedModel = ''
  await runPendingChecks()
}
function cancel(): void {
  // The form is local and dies with the panel: dropping it IS the cancel.
  applyTheme(baseTheme)
  toast(t('settings.discarded'))
  emit('close')
}
/** Leaving without saving (Back to chat, the question's Discard): the theme
 *  preview goes back to the one that is saved. */
function leave(): void {
  applyTheme(baseTheme)
  emit('close')
}
/** Escape, when no section covers the list: on a phone it walks back to the
 *  list first, and only from there would it ask about changes. */
function onEscape(ask: () => void): void {
  if (secOpen.value) toHome()
  else ask()
}

// --- the panel's own dialogs --------------------------------------------------
const qrOpen = ref(false)
const scanOpen = ref(false)
const backupFile = ref('')
const unpairTarget = ref<PairingRow | null>(null)
/** Any dialog of the panel takes the Escape before the frame does (the
 *  closing question is the frame's own). */
const anyDialog = computed(() => check.value !== null || qrOpen.value || scanOpen.value || backupFile.value !== '' || unpairTarget.value !== null)

onMounted(() => {
  navTitle.value?.focus({ preventScroll: true })
  void refreshPairings()
  void refreshKnown()
  void refreshDiag()
  void loadModels()
  void getDeviceId().then((id) => { myDeviceId = id; myName.value = defaultDeviceName(id) })
})
onBeforeUnmount(() => {
  // The panel's own layer first when a section sits above the frame's.
  if (secBackToken >= 0) { closeLayer(secBackToken); secBackToken = -1 }
})

// --- nav statuses ------------------------------------------------------------
// One line per section, from the real state only — nothing invented.
const pairings = ref<PairingRow[]>([])
async function refreshPairings(): Promise<void> {
  pairings.value = await listPairings()
}
// Follows the card's working copy while it is edited, like the two lines above.
const webOn = computed(() => toSearchConfig(web.value).mode !== 'off')
/** The list leaves the tab order while a section covers it (phone). */
const navInert = computed(() => (isMobile.value && secOpen.value) || undefined)
/** One Privacy row: a destination, its flow text and the section it opens. */
interface PrivRow {
  name: string
  sec: SecKey
  dot: 'own' | 'third' | 'warn'
  /** The flow line's "what leaves → to whom", or `warn` when the
   *  destination is not usable yet. */
  label: string
  host: string
  warn: string
}
/** What leaves this device, one row per destination: the chat server (always,
 *  warn when the address is missing or unreachable), web search when it is on
 *  (`webOn` is the card's own rule: on AND with an address), the sync relay
 *  once a device is paired. The texts are the cards' flow texts. */
const privRows = computed<PrivRow[]>(() => {
  const rows: PrivRow[] = [
    {
      name: t('settings.sec.model'),
      sec: 'model',
      dot: flow.value.dot,
      label: t('settings.model.flow'),
      host: hostOf(form.endpointUrl.trim()),
      warn: flow.value.text,
    },
  ]
  // `webOn` is the card's own rule: on AND with an address to send to.
  if (webOn.value)
    rows.push({ name: t('web.name'), sec: 'web', dot: 'own', label: t('web.flow.queries'), host: hostOf(web.value.url.trim()), warn: '' })
  if (syncFlow.value.host)
    rows.push({ name: t('settings.sec.sync'), sec: 'sync', dot: 'own', label: t('sync.encrypted'), host: syncFlow.value.host, warn: '' })
  return rows
})
const status = computed<Record<SecKey, string>>(() => ({
  // Follows the form while it is edited, like the mockup's status line.
  general: `${langName(gen.language)} · ${themeName(gen.theme)}`,
  model: store.settings.chatModel || t('settings.status.toConfigure'),
  web: webOn.value ? t('settings.status.webOn') : t('settings.status.webOff'),
  sync: pairings.value.length
    ? plural(1 + pairings.value.length, 'settings.status.devices.one', 'settings.status.devices.many')
    : t('settings.status.syncOff'),
  data: plural(entries.value, 'settings.status.entries.one', 'settings.status.entries.many'),
  privacy: plural(privRows.value.length, 'settings.status.dest.one', 'settings.status.dest.many'),
}))

// --- sync / pairing --------------------------------------------------
const qrDataUrl = ref('')
const scanError = ref('')
const scanVideo = ref<HTMLVideoElement | null>(null)
let scanStream: MediaStream | null = null
let myDeviceId = ''

// "What leaves → to whom": one calm line, never an error state
// — a rendezvous that cannot happen now simply happens later.
// Follows the draft, like the model card: the destination is named
// before Save, and a malformed self relay says so instead of failing
// quietly later. Connection state (live) only refines a valid setup.
const syncFlow = computed(() => {
  if (syncDraft.mode === 'off') return { dot: undefined as 'own' | undefined, host: '', text: t('web.flow.off') }
  if (syncDraft.mode === 'self' && syncErrors.value.relayUrl)
    return { dot: 'warn' as const, host: '', text: t('sync.relayNeeded') }
  // A draft that differs from what is saved has not been tried yet:
  // name it, never judge it by the live service's state.
  const unsaved =
    syncDraft.mode !== store.settings.sync.mode ||
    syncDraft.relayUrl !== store.settings.sync.relayUrl ||
    syncDraft.stunUrl !== store.settings.sync.stunUrl ||
    syncDraft.turnUrl !== store.settings.sync.turnUrl
  if (!unsaved && syncStatus.relayError === 'device-id-taken')
    return { dot: 'warn' as const, host: '', text: t('sync.idTaken') }
  if (!unsaved && !syncStatus.connected) return { dot: 'warn' as const, host: '', text: t('sync.unreachable') }
  const host = syncDraft.mode === 'managed' ? MANAGED_HOST : hostOf(syncDraft.relayUrl.trim())
  return { dot: 'own' as const, host, text: '' }
})

/** This device's own state, shown once a device is paired. */
const syncStateText = computed(() =>
  syncStatus.busy
    ? t('sync.busy')
    : syncStatus.lastSyncAt
      ? tf('sync.last', { when: new Date(syncStatus.lastSyncAt).toLocaleString(locale()) })
      : t('sync.quiet'),
)

/** A paired row: online while the relay sees it, else the pairing date. */
const peerState = (p: PairingRow): string =>
  syncStatus.roster.includes(p.peerDeviceId)
    ? t('sync.online')
    : tf('sync.pairedOn', { date: new Date(p.pairedAt).toLocaleDateString(locale()) })

function onSyncNow(): void {
  void syncNow()
}

/** Base side: mint a secret + room, show their QR (a new QR replaces
 *  the pending one). The room is what makes this pairing private on
 *  the relay: presence is shared within the pair only. */
async function openPairQr(): Promise<void> {
  const deviceId = await getDeviceId()
  const psk = newPairingSecret()
  const room = newRoomId()
  await setPendingSecret(psk, room)
  // Immediate like the pairing itself: the QR carries the draft's
  // servers, so persist them first — base and rover then agree.
  await store.update({ sync: { ...syncDraft } })
  Object.assign(baseSync, syncDraft) // saved: no change left to cancel
  applySyncConfig(syncDraft)
  qrDataUrl.value = await renderQr(
    makeQrPayload(deviceId, defaultDeviceName(deviceId), psk, room, qrSyncConfig(syncDraft)),
  )
  qrOpen.value = true
}

async function startScan(): Promise<void> {
  scanError.value = ''
  scanOpen.value = true
  // The <video> must be mounted before the stream can be attached
  // (nextTick), and the camera must be requested HERE — a sourceless
  // video never fires `play`, so keying the camera off @play would
  // deadlock (no getUserMedia, no permission prompt, nothing shown).
  await nextTick()
  void startCamera()
}

function stopScan(): void {
  scanStream?.getTracks().forEach((tr) => tr.stop())
  scanStream = null
  if (scanVideo.value) scanVideo.value.srcObject = null
}

/** Rover side: camera loop, decode, store the pairing on first hit. */
async function startCamera(): Promise<void> {
  const video = scanVideo.value
  if (!video || scanStream) return
  try {
    myDeviceId = await getDeviceId()
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
    video.srcObject = scanStream
    await video.play()
  } catch {
    scanError.value = t('sync.noCamera')
    stopScan()
    return
  }
  const canvas = document.createElement('canvas')
  const tick = async () => {
    if (!scanOpen.value || !scanStream) return stopScan()
    if (video.videoWidth > 0) {
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.drawImage(video, 0, 0)
        const payload = await decodeQrFrame(ctx.getImageData(0, 0, canvas.width, canvas.height))
        // Ignore our own code (two base screens side by side).
        if (payload && payload.deviceId !== myDeviceId) {
          stopScan()
          void savePairing(payload.deviceId, payload.name, payload.psk, payload.room)
          // The QR's servers, adopted unconditionally: this device
          // takes the base's relay/STUN/TURN (managed clears the
          // typed fields) and restarts the service on them.
          if (payload.sync) {
            // Adopted servers, but the consent record is this device's
            // own: keep prior acceptances, add the adopted mode.
            const adopted = {
              ...adoptQrSync(payload.sync),
              accepted: [...new Set([...store.settings.sync.accepted, payload.sync.mode])],
            }
            Object.assign(syncDraft, adopted)
            Object.assign(baseSync, adopted)
            await store.update({ sync: adopted })
            applySyncConfig(adopted)
          }
          scanOpen.value = false
          void refreshPairings()
          return
        }
      }
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

async function confirmUnpair(): Promise<void> {
  const target = unpairTarget.value
  unpairTarget.value = null
  if (target) {
    await removePairing(target.peerDeviceId)
    await refreshPairings()
  }
}

// --- Data + backup -----------------------------------------------
// One JSON file with everything (the V2 sync state, minus the API keys).
// Import goes through the sync merge path — it merges, it never clobbers.
// Both act at once: neither joins the panel's dirty check.
const backupPick = ref<HTMLInputElement | null>(null)

/** Conversations + wiki entries + the projects other than Clea (root). */
const entries = ref(0)
/** The storage estimate's size, formatted; '' = the browser gives none. */
const dataSize = ref('')

/** "4.2 MB" — FR "4,2 Mo": one decimal, the browser's own units. */
function fmtBytes(n: number): string {
  const units = lang.value === 'fr' ? ['o', 'Ko', 'Mo', 'Go'] : ['B', 'kB', 'MB', 'GB']
  let i = 0
  while (i < 3 && n >= 1024) {
    n /= 1024
    i++
  }
  const num = i === 0 ? String(Math.round(n)) : n.toFixed(1).replace('.', lang.value === 'fr' ? ',' : '.')
  return `${num} ${units[i]}`
}

async function refreshData(): Promise<void> {
  const [convs, wiki, projects] = await Promise.all([
    db.conversations.count(),
    db.wiki.count(),
    db.projects.count(),
  ])
  entries.value = convs + wiki + Math.max(0, projects - 1)
  let usage: number | undefined
  try {
    usage = (await navigator.storage?.estimate())?.usage
  } catch {
    usage = undefined // no estimate here: the lead drops the size
  }
  dataSize.value = typeof usage === 'number' ? fmtBytes(usage) : ''
}

/** "{n} entries, about 4.2 MB, stored on this device." (the mockup's lead). */
const dataLead = computed(() => {
  const what = { n: entries.value, noun: plural(entries.value, 'settings.data.entry.one', 'settings.data.entry.many') }
  return dataSize.value ? tf('settings.data.lead', { ...what, size: dataSize.value }) : tf('settings.data.leadNoSize', what)
})

async function doExport(): Promise<void> {
  downloadText(`clea-backup-${new Date().toISOString().slice(0, 10)}.json`, await exportBackup(), 'application/json')
  toast(t('backup.created'))
}

/** the file picker fills `backupFile`; the ModalDialog confirms. */
async function onPickBackup(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement
  const f = input.files?.[0]
  input.value = '' // allow picking the same file twice in a row
  if (!f) return
  backupFile.value = await f.text()
}

/** The result is a toast: the dialog above already said what the
 *  merge does, the toast says what happened. */
async function confirmBackup(): Promise<void> {
  try {
    await importBackup(backupFile.value)
    toast(t('backup.imported'))
    void refreshData() // the lead counts what is in the database — and it just changed
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err))
  } finally {
    backupFile.value = '' // closes the dialog either way
  }
}

// Diagnostics (the other half of the quiet-failures rule: the user must
// be able to SEE that nothing can work — e.g. the relay is down).
const diagLog = ref<SyncLogEntry[]>([])
const myName = ref('')

async function refreshDiag(): Promise<void> {
  diagLog.value = (await readSyncLog()).slice(-8)
}

const peerLabel = (id: string): string => (id === 'relay' ? t('sync.diagRelay') : defaultDeviceName(id))
</script>

<template>
  <SettingsFrame
    :dirty="dirty"
    :label="t('settings.panelTitle')"
    :ids="{ panel: 'settings', foot: 'settings-foot', save: 'save-settings' }"
    :panel-class="secOpen ? 'sec-open' : undefined"
    :dialogs-open="anyDialog"
    :escape="onEscape"
    @save="save"
    @cancel="cancel"
    @close="leave"
  >
    <template #default="{ askClose }">
    <nav class="gs-nav" data-testid="settings-nav" :aria-label="t('settings.navAria')" :inert="navInert">
      <div class="gs-head">
        <h2 ref="navTitle" tabindex="-1">{{ t('settings.panelTitle') }}</h2>
        <button v-if="isMobile" class="icon-btn" type="button" data-testid="close-settings" :aria-label="t('settings.closeAria')" @click="askClose">
          <Icon name="close" aria-hidden="true" />
        </button>
      </div>
      <div class="nav-list">
        <div v-for="(group, gi) in GROUPS" :key="gi" class="nav-group">
          <button
            v-for="k in group"
            :key="k"
            class="nav-item"
            :ref="(el) => { navItems[k] = el as HTMLElement | null }"
            :data-testid="`settings-nav-${k}`"
            :aria-current="cur === k ? 'page' : undefined"
            type="button"
            @click="goSec(k)"
          >
            <Icon v-if="k === 'general'" name="sliders" aria-hidden="true" />
            <svg v-else-if="k === 'model'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3" /><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" /></svg>
            <Icon v-else-if="k === 'web'" name="web" aria-hidden="true" />
            <Icon v-else-if="k === 'sync'" name="sync" aria-hidden="true" />
            <svg v-else-if="k === 'data'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="6" rx="7.5" ry="3" /><path d="M4.5 6v12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6M4.5 12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3" /></svg>
            <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7.5 2.5v6c0 4.5-3 8-7.5 9.5-4.5-1.5-7.5-5-7.5-9.5v-6L12 3Z" /><path d="m8.5 12 2.5 2.5 4.5-5" /></svg>
            <span><b>{{ secLabel[k]() }}</b><em>{{ status[k] }}</em></span>
            <Icon name="chevron-right" class="chev" aria-hidden="true" />
          </button>
        </div>
      </div>
    </nav>

    <div class="gs-main">
      <div class="gs-head">
        <button v-if="isMobile" class="icon-btn" type="button" data-testid="settings-back" :aria-label="t('settings.backAria')" @click="toHome">
          <Icon name="chevron-left" aria-hidden="true" />
        </button>
        <h2 ref="secTitle" tabindex="-1" data-testid="settings-title">{{ secLabel[cur]() }}</h2>
        <button v-if="!isMobile" class="icon-btn" type="button" data-testid="close-settings" :aria-label="t('settings.closeAria')" @click="askClose">
          <Icon name="close" aria-hidden="true" />
        </button>
      </div>

      <div class="gs-pane" ref="pane">
        <!-- General: the language and the appearance wait for
             Save (the theme only previews), the delete switch under its own
             group title. -->
        <section v-if="cur === 'general'" class="sec" data-testid="settings-general">
          <Group>
            <Row>
              <div class="lang" data-testid="settings-language">
                <ChoiceField :label="t('settings.language')" :options="LANGS" v-model="gen.language" />
              </div>
            </Row>
            <Row stack>
              <label>{{ t('settings.theme') }}</label>
              <template #end>
                <Segments
                  data-testid="settings-theme"
                  :options="THEMES"
                  :model-value="gen.theme"
                  :label="t('settings.theme')"
                  @update:model-value="pickTheme"
                />
              </template>
              </Row>
            </Group>

            <h3 class="grp-t">{{ t('settings.conversations') }}</h3>

            <Group>
              <Row for-id="settings-skip-delete">
                <b>{{ t('settings.del.noConfirm') }}</b>
                <small>{{ t('settings.del.noConfirm.hint') }}</small>
                <template #end>
                  <input
                    id="settings-skip-delete"
                    v-model="gen.skipDeleteConfirm"
                    type="checkbox"
                    class="switch"
                    data-testid="settings-skip-delete"
                  />
                </template>
              </Row>
            </Group>
          </section>

          <!-- Model: the server card, then the models. -->
          <section v-else-if="cur === 'model'" class="sec" data-testid="settings-model">
            <p class="lead">{{ t('settings.model.lead') }}</p>

            <!-- This device cannot reach the address it saved: say it, and only
                 when another device has an address to offer instead. -->
            <div v-if="downShown" class="errb" role="alert" data-testid="model-down">
              <b>{{ t('settings.model.downTitle') }}</b>
              <p>{{ tf('settings.model.downText', { host: hostOf(failedAddr) }) }}</p>
            </div>

            <Group class="srv" data-testid="model-card">
              <div class="feat">
                <FlowLine :dot="flow.dot">
                  <template v-if="flow.warn">{{ flow.text }}</template>
                  <template v-else>{{ t('settings.model.flow') }} → <b>{{ hostOf(form.endpointUrl.trim()) }}</b></template>
                </FlowLine>
              </div>
              <div class="row stack">
                <label for="endpoint-url">{{ t('settings.model.server') }}</label>
                <input
                  id="endpoint-url"
                  data-testid="endpoint-url"
                  class="mono"
                  type="text"
                  inputmode="url"
                  autocapitalize="off"
                  spellcheck="false"
                  v-model="form.endpointUrl"
                />
                <p class="hint">{{ t('settings.model.serverHint') }}</p>
                <p v-if="insecureHttpWarn(form.endpointUrl)" class="hint warnline">
                  <span class="dot warn" />
                  <span>{{ t('settings.model.insecureHttp') }}</span>
                </p>
              </div>
              <div class="row stack">
                <label for="api-key">{{ t('settings.model.apiKey') }}</label>
                <div class="inl">
                  <input
                    id="api-key"
                    data-testid="api-key"
                    class="mono"
                    :type="keyShown ? 'text' : 'password'"
                    autocomplete="off"
                    :placeholder="t('settings.model.apiKeyPh')"
                    v-model="form.apiKey"
                  />
                  <button
                    class="icon-btn"
                    type="button"
                    :aria-label="keyShown ? t('settings.model.hideKey') : t('settings.model.showKey')"
                    :aria-pressed="keyShown"
                    @click="keyShown = !keyShown"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" /><circle cx="12" cy="12" r="3" /></svg>
                  </button>
                </div>
                <p class="hint">{{ t('settings.model.keyHint') }}</p>
              </div>

              <!-- The addresses the OTHER devices proved (lib/sync/shared.ts).
                   Never probed — the human picks, Save checks. -->
              <details ref="knEl" v-if="known.length > 0" class="more" data-testid="known-chat" :open="knShown" @toggle="onKnToggle">
                <summary class="row">
                  <div class="tx"><b>{{ t('settings.model.known') }}</b><small>{{ knSummary }}</small></div>
                  <Icon name="chevron-right" class="chev" aria-hidden="true" />
                </summary>
                <div class="knl">
                  <div v-for="a in known" :key="a.addr" class="row kn">
                    <div class="tx"><b>{{ a.addr }}</b><small>{{ tf('settings.model.usedBy', { by: a.by }) }}</small></div>
                    <span v-if="form.endpointUrl.trim() === a.addr" class="end">{{ t('settings.model.chosen') }}</span>
                    <button
                      v-else
                      class="link"
                      type="button"
                      :aria-label="tf('settings.model.useAria', { addr: a.addr })"
                      @click="useAddress(a.addr)"
                    >
                      {{ t('settings.model.use') }}
                    </button>
                  </div>
                  <p class="kn-note">{{ t('settings.model.knNote') }}</p>
                </div>
              </details>
            </Group>

            <!-- Unit S3b: the models — the Clea project's chat model, then
                 the wiki search (settings "Models"). -->
            <h3 class="grp-t">{{ t('settings.models') }}</h3>

            <Group class="srv">
              <div class="row stack">
                <!-- Picker when the server listed models, free text otherwise. -->
                <ChoiceField
                  data-testid="settings-chat-model"
                  :label="t('settings.model.chatModel')"
                  :models="chatModels"
                  :has-list="hasList"
                  v-model="form.chatModel"
                >
                  <template #end>
                    <button class="icon-btn" type="button" :aria-label="t('settings.model.refresh')" @click="loadModels(true)">
                      <Icon name="sync" aria-hidden="true" />
                    </button>
                  </template>
                </ChoiceField>
                <p class="hint">{{ modelHint }}</p>
              </div>

              <details class="more" data-testid="settings-wiki-search">
                <summary class="row">
                  <div class="tx"><b>{{ t('settings.wiki.search') }}</b><small>{{ wikiStatus }}</small></div>
                  <Icon name="chevron-right" class="chev" aria-hidden="true" />
                </summary>
                <div class="row stack">
                  <ChoiceField
                    data-testid="settings-embeddings-model"
                    :label="t('settings.model.embedModel')"
                    :models="embeddingModels"
                    :none-label="t('settings.model.embedNone')"
                    :has-list="hasList"
                    v-model="form.embeddingsModel"
                  />
                  <p class="hint">{{ t('settings.model.embedHint') }}</p>
                  <p v-if="insecureHttpWarn(form.embeddingsUrl)" class="hint warnline">
                    <span class="dot warn" />
                    <span>{{ t('settings.model.insecureHttp') }}</span>
                  </p>
                </div>
                <!-- This server does not serve the wiki model. It says so, and the
                     model is never replaced by another one. -->
                <div v-if="embedAbsent" class="row stack">
                  <p class="hint warnline">
                    <span class="dot warn" />
                    <span>{{ t('settings.model.embedAbsentA') }} <b>{{ embModel }}</b>{{ t('settings.model.embedAbsentB') }}</span>
                  </p>
                </div>
                <div class="row stack">
                  <label for="embeddings-url">{{ t('settings.model.embedAddr') }}</label>
                  <input
                    id="embeddings-url"
                    data-testid="embeddings-url"
                    class="mono"
                    type="text"
                    inputmode="url"
                    :placeholder="t('settings.model.embedAddrPh')"
                    autocapitalize="off"
                    spellcheck="false"
                    v-model="form.embeddingsUrl"
                  />
                </div>
                <div v-if="embedAbsent && knownEmb.length > 0" class="knl" data-testid="known-embeddings">
                  <div class="row"><div class="tx"><b>{{ tf('settings.model.knEmbTitle', { model: embModel }) }}</b></div></div>
                  <div v-for="a in knownEmb" :key="a.addr" class="row kn">
                    <div class="tx"><b>{{ a.addr }}</b><small>{{ tf('settings.model.usedBy', { by: a.by }) }}</small></div>
                    <span v-if="form.embeddingsUrl.trim() === a.addr" class="end">{{ t('settings.model.chosen') }}</span>
                    <button
                      v-else
                      class="link"
                      type="button"
                      :aria-label="tf('settings.model.useAria', { addr: a.addr })"
                      @click="useAddress(a.addr, 'embeddingsUrl')"
                    >
                      {{ t('settings.model.use') }}
                    </button>
                  </div>
                  <p class="kn-note">{{ t('settings.model.knNote') }}</p>
                </div>
              </details>
            </Group>

            <p v-if="!canSave" class="muted">{{ t('settings.required') }}</p>
          </section>

          <!-- Web: the card edits this panel's copy, Save writes it. -->
          <section v-else-if="cur === 'web'" class="sec" data-testid="web-search-section">
            <WebSearchCard v-model="web" />
          </section>

          <!-- Sync (settings [data-sec="sync"]): the mode segment and,
               for self-hosted, this device's relay / STUN / TURN (the
               flow line names the destination). The devices carry the
               pairings; the QR is gated on a usable relay. -->
          <section v-else-if="cur === 'sync'" class="sec" data-testid="sync-section">
            <p class="lead">{{ t('sync.lead') }}</p>

            <Group class="sync-card srv" data-testid="sync-card">
              <div class="feat">
                <Segments
                  data-testid="sync-mode"
                  :options="SYNC_MODES"
                  :model-value="syncDraft.mode"
                  :label="t('sync.modeLabel')"
                  @update:model-value="chooseSyncMode"
                />
                <FlowLine data-testid="sync-state" :dot="syncFlow.dot">
                  <template v-if="syncFlow.host">{{ t('sync.encrypted') }} → <b>{{ syncFlow.host }}</b></template>
                  <template v-else>{{ syncFlow.text }}</template>
                  <template v-if="syncDraft.mode !== 'off'" #action>
                    <button type="button" data-testid="sync-details" :aria-label="t('sync.detailsAria')" @click="openSyncReview">
                      {{ t('sync.details') }}
                    </button>
                  </template>
                </FlowLine>
              </div>

              <!-- Disclosure, in the card (desktop): the fields wait
                   behind it. Phone: the ModalDialog below. -->
              <DisclosureFacts
                v-if="!isMobile && syncPending"
                ref="syncDisc"
                :title="syncPending.review ? t('sync.discReview') : t('sync.discTitle')"
              >
                <template #out>{{ t('sync.disc.out') }}</template>
                <template #to>{{ syncPending.mode === 'managed' ? t('sync.disc.toManaged') : t('sync.disc.toSelf') }}</template>
                <template #stays>{{ t('sync.disc.stays') }}</template>
                <template #actions>
                  <div class="acts">
                    <button v-if="syncPending.review" class="btn" data-testid="sync-disc-close" type="button" @click="cancelSyncPending">
                      {{ t('common.close') }}
                    </button>
                    <template v-else>
                      <button class="btn" data-testid="sync-disc-no" type="button" @click="cancelSyncPending">
                        {{ t('sync.disc.no') }}
                      </button>
                      <button class="btn cta" data-testid="sync-disc-ok" type="button" @click="confirmSyncPending">
                        {{ t('sync.disc.ok') }}
                      </button>
                    </template>
                  </div>
                </template>
              </DisclosureFacts>

              <template v-if="!syncPending && syncDraft.mode === 'self'">
                <div class="row stack">
                  <label for="sync-relay">{{ t('sync.relay') }}</label>
                  <input
                    id="sync-relay"
                    data-testid="sync-relay"
                    class="mono"
                    type="text"
                    inputmode="url"
                    autocapitalize="off"
                    spellcheck="false"
                    placeholder="wss://relay.home:1443"
                    v-model="syncDraft.relayUrl"
                  />
                  <p class="hint">{{ t('sync.relayHint') }}</p>
                  <p v-if="syncErrors.relayUrl" class="hint error-text" data-testid="sync-relay-error">{{ t('sync.relayInvalid') }}</p>
                </div>
                <div class="row stack">
                  <label for="sync-stun">{{ t('sync.stun') }}</label>
                  <input
                    id="sync-stun"
                    data-testid="sync-stun"
                    class="mono"
                    type="text"
                    autocapitalize="off"
                    spellcheck="false"
                    placeholder="stun:stun.home:3478"
                    v-model="syncDraft.stunUrl"
                  />
                  <p class="hint">{{ t('sync.stunHint') }}</p>
                  <p v-if="syncErrors.stunUrl" class="hint error-text" data-testid="sync-stun-error">{{ t('sync.stunInvalid') }}</p>
                </div>
                <div class="row stack">
                  <label for="sync-turn">{{ t('sync.turn') }} <i>({{ t('common.optional') }})</i></label>
                  <input
                    id="sync-turn"
                    data-testid="sync-turn"
                    class="mono"
                    type="text"
                    autocapitalize="off"
                    spellcheck="false"
                    placeholder="turn:turn.home:3478"
                    v-model="syncDraft.turnUrl"
                  />
                  <p class="hint">{{ t('sync.turnHint') }}</p>
                  <p v-if="syncErrors.turnUrl" class="hint error-text" data-testid="sync-turn-error">{{ t('sync.turnInvalid') }}</p>
                </div>
              </template>
              <p v-else-if="!syncPending && syncDraft.mode === 'managed'" class="note" data-testid="sync-managed-note">{{ t('sync.managedNote') }}</p>
            </Group>

            <h3 class="grp-t">{{ t('sync.devices') }}</h3>

            <Group data-testid="sync-devices">
              <Row>
                <template #icon>
                  <Icon v-if="isMobile" name="phone" aria-hidden="true" />
                  <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>
                </template>
                <b>{{ t('sync.thisDevice') }}</b>
                <small v-if="pairings.length === 0" data-testid="sync-none">{{ t('sync.notPaired') }}</small>
                <small v-else>{{ syncStateText }}</small>
              </Row>

              <Row v-for="p in pairings" :key="p.peerDeviceId" data-testid="sync-device">
                <template #icon>
                  <Icon name="phone" aria-hidden="true" />
                </template>
                <b>{{ p.peerName }}</b>
                <small>{{ peerState(p) }}</small>
                <template #end>
                  <button class="link" type="button" data-testid="sync-unpair" @click="unpairTarget = p">{{ t('sync.unpair') }}</button>
                </template>
              </Row>

              <Row as-button act data-testid="sync-add-device" :disabled="!syncReady" @click="openPairQr">
                <template #icon>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="6" height="6" rx="1" /><rect x="14" y="4" width="6" height="6" rx="1" /><rect x="4" y="14" width="6" height="6" rx="1" /><path d="M14 14h2v2h-2zM18 18h2v2h-2z" /></svg>
                </template>
                <b>{{ t('sync.showCode') }}</b>
              </Row>
              <Row as-button act data-testid="sync-scan" @click="startScan">
                <template #icon>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" /></svg>
                </template>
                <b>{{ t('sync.scan') }}</b>
              </Row>
              <Row as-button act data-testid="sync-now" :disabled="syncStatus.busy" @click="onSyncNow">
                <template #icon>
                  <Icon name="sync" aria-hidden="true" />
                </template>
                <b>{{ t('sync.now') }}</b>
              </Row>
            </Group>

            <!-- iPhone/Android suspend a backgrounded tab: sync silently stops.
                 Say it once, so an empty sync is not a mystery. -->
            <p class="note">{{ t('sync.noteQr') }}</p>
            <p class="note">{{ t('sync.noteShared') }}</p>
            <p class="note" data-testid="sync-foreground">{{ t('sync.foreground') }}</p>

            <details class="more sync-diag" data-testid="sync-diag" @toggle="refreshDiag">
              <summary class="row">
                <div class="tx"><b>{{ t('sync.diag') }}</b></div>
                <Icon name="chevron-right" class="chev" aria-hidden="true" />
              </summary>
              <ul class="sync-diag-list">
                <li data-testid="sync-diag-relay">
                  {{ t('sync.diagRelay') }} : {{ syncStatus.connected ? t('sync.diagOn') : t('sync.diagOff') }}
                </li>
                <li>{{ t('sync.diagThis') }} : {{ myName }}</li>
                <li>{{ t('sync.diagSeen') }} : {{ syncStatus.roster.map(peerLabel).join(', ') || '—' }}</li>
                <template v-if="diagLog.length">
                  <li>{{ t('sync.diagLog') }} :</li>
                  <li v-for="(e, i) in diagLog" :key="i" class="sync-diag-line">
                    {{ new Date(e.ts).toLocaleTimeString(locale()) }} · {{ peerLabel(e.peer) }} · {{ e.outcome }}{{ e.detail ? ` (${e.detail})` : '' }}
                  </li>
                </template>
              </ul>
            </details>
          </section>

          <!-- Data: what is stored here, and the one JSON
               file that carries it out or in. -->
          <section v-else-if="cur === 'data'" class="sec" data-testid="backup-section">
            <p class="lead">{{ dataLead }}</p>

            <Group>
              <Row as-button act data-testid="backup-export" @click="doExport()">
                <template #icon>
                  <Icon name="download" aria-hidden="true" />
                </template>
                <b>{{ t('backup.exportAll') }}</b>
                <small>{{ t('backup.exportAllHint') }}</small>
              </Row>
              <Row as-button act data-testid="backup-import" @click="backupPick?.click()">
                <template #icon>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M5 20h14" /></svg>
                </template>
                <b>{{ t('backup.importFile') }}</b>
                <small>{{ t('backup.importFileHint') }}</small>
              </Row>
            </Group>
            <input ref="backupPick" hidden type="file" accept="application/json,.json" data-testid="backup-file" @change="onPickBackup" />

            <p class="note">{{ t('backup.noteWiki') }}</p>
          </section>

          <!-- Privacy: everything that leaves the app, one row per
               destination — a row opens the section that owns it. -->
          <section v-else class="sec priv" data-testid="settings-privacy">
            <p class="lead">{{ t('settings.privacy.lead') }}</p>

            <Group>
              <Row v-for="r in privRows" :key="r.sec" as-button data-testid="privacy-row" @click="goSec(r.sec)">
                <template #icon>
                  <span class="dot" :class="r.dot" />
                </template>
                <b>{{ r.name }}</b>
                <small>{{ r.warn || `${r.label} → ${r.host}` }}</small>
                <template #end>
                  <Icon name="chevron-right" class="chev" aria-hidden="true" />
                </template>
              </Row>
              <!-- Nothing to send anywhere: the model server is the only row
                   that is always there, so this is the fallback, not the rule. -->
              <Row v-if="!privRows.length">
                <template #icon>
                  <span class="dot" />
                </template>
                {{ t('settings.privacy.none') }}
              </Row>
            </Group>

            <p class="note">{{ t('settings.privacy.note') }}</p>
          </section>
        </div>
      </div>
    </template>
  </SettingsFrame>

  <!-- Phone: the sync disclosure is the house bottom sheet. -->
  <ModalDialog
    v-if="isMobile && syncPending"
    data-testid="sync-disclosure"
    :title="syncPending.review ? t('sync.discReview') : t('sync.discTitle')"
    :hide-cancel="syncPending.review"
    :confirm-label="syncPending.review ? t('common.close') : t('sync.disc.ok')"
    :cancel-label="t('sync.disc.no')"
    @confirm="confirmSyncPending"
    @cancel="cancelSyncPending"
  >
    <DisclosureFacts>
      <template #out>{{ t('sync.disc.out') }}</template>
      <template #to>{{ syncPending.mode === 'managed' ? t('sync.disc.toManaged') : t('sync.disc.toSelf') }}</template>
      <template #stays>{{ t('sync.disc.stays') }}</template>
    </DisclosureFacts>
  </ModalDialog>

  <!-- Backup import confirmation. -->
  <ModalDialog
    v-if="backupFile"
    :title="t('backup.import')"
    :text="t('backup.confirmText')"
    :confirm-label="t('backup.import')"
    @confirm="confirmBackup()"
    @cancel="backupFile = ''"
  />

  <!-- Pair QR (base side). -->
  <ModalDialog
    v-if="qrOpen"
    :title="t('sync.add')"
    :text="t('sync.addHint')"
    :confirm-label="t('sync.close')"
    @confirm="qrOpen = false"
    @cancel="qrOpen = false"
  >
    <img v-if="qrDataUrl" class="sync-qr" :src="qrDataUrl" :alt="t('sync.add')" data-testid="sync-qr" />
  </ModalDialog>

  <!-- Scan (rover side). -->
  <ModalDialog
    v-if="scanOpen"
    :title="t('sync.scan')"
    :confirm-label="t('sync.close')"
    @confirm="scanOpen = false; stopScan()"
    @cancel="scanOpen = false; stopScan()"
  >
    <p v-if="scanError" class="error-text" data-testid="sync-scan-error">{{ scanError }}</p>
    <p v-else class="muted">{{ t('sync.scanning') }}</p>
    <video ref="scanVideo" class="sync-scan-video" autoplay playsinline muted data-testid="sync-scan-video" />
  </ModalDialog>

  <!-- Save with a changed address: the key goes there, once (S3a). -->
  <ModalDialog
    v-if="check?.phase === 'run'"
    :title="t('settings.model.checkTitle')"
    :confirm-label="t('common.close')"
    hide-actions
  >
    <p class="modal-text">
      {{ t('settings.model.checkTo') }} <span class="mono">{{ check.to }}</span>
      {{ t('settings.model.checkAnd') }} <b>{{ check.model }}</b>.
    </p>
    <p class="wt">{{ t('settings.model.checking') }}</p>
  </ModalDialog>

  <!-- A changed address that does not serve the model, or does not
       answer: warn, but the human may keep the typed settings anyway. -->
  <ModalDialog
    v-else-if="check?.phase === 'warn'"
    :title="check.kind === 'absent' ? t('settings.model.warnAbsentTitle') : t('settings.model.warnUnreachableTitle')"
    :confirm-label="t('settings.model.confirmAnyway')"
    @confirm="confirmCheck()"
    @cancel="cancelCheck()"
  >
    <p class="modal-text">
      <span class="mono">{{ check.to }}</span>
      {{ tf(check.kind === 'absent' ? 'settings.model.warnAbsentText' : 'settings.model.warnUnreachableText', { model: check.model }) }}
    </p>
    <p class="modal-text">
      <template v-if="check.from">
        {{ tf('settings.model.warnKeep', { addr: check.from }) }}
      </template>
      <template v-else>{{ t('settings.model.warnNoPrev') }}</template>
    </p>
  </ModalDialog>

  <!-- Unpair confirmation. -->
  <ModalDialog
    v-if="unpairTarget"
    :title="t('sync.unpair')"
    :text="tf('sync.unpairConfirm', { name: unpairTarget.peerName })"
    :confirm-label="t('sync.unpair')"
    :danger="true"
    @confirm="confirmUnpair()"
    @cancel="unpairTarget = null"
  />
</template>

<style scoped>
/* This panel's own part of the settings shell — the frame's shell and
   foot are SettingsFrame.vue, the layout the two panels share is in
   style.css. House tokens only. */
.gs-nav {
  grid-area: 1 / 1 / 3 / 2;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-side);
  border-right: 1px solid var(--line);
}
.gs-head h2 { font-size: 20px; outline: none; font-weight: 600; flex: 1; min-width: 0; }

.nav-list { flex: 1; overflow-y: auto; padding: 4px 12px 20px; }
.nav-group + .nav-group { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line); }
.nav-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 12px;
  text-align: left;
  border: 0;
  background: none;
  padding: 9px 10px;
  border-radius: 10px;
}
.nav-item:hover:not(:disabled) { background: var(--hover); color: var(--ink); }
.nav-item > svg { width: 18px; height: 18px; flex-shrink: 0; color: var(--ink-2); }
.nav-item .chev { display: none; color: var(--ink-3); }
.nav-item span { flex: 1; min-width: 0; }
.nav-item b { display: block; font-size: 14px; font-weight: 600; line-height: 1.35; }
.nav-item em {
  display: block;
  font-style: normal;
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nav-item[aria-current] { background: var(--accent-soft); }
.nav-item[aria-current] > svg:first-child { color: var(--accent-2); }

/* The drawer's content column, beside the nav. */
.gs-main { grid-area: 1 / 2; background: var(--bg); position: relative; }

/* The mockup's language row: the field's label on the left, the field at
   the row's end (the house ChoiceField stacks the two). */
.lang :deep(.cf) { display: flex; align-items: center; gap: 12px; }
.lang :deep(.cf-label) { flex: 1; }

/* The Model and Sync sections — settings [data-sec="model"],
   [data-sec="sync"], house tokens. Scoped under .srv (both cards wear
   it) so the row rules never reach the house Row component. */
.lead { margin: 0 0 20px; font-size: 14px; color: var(--ink-2); max-width: 58ch; text-wrap: pretty; }
.errb { margin: 0 0 16px; }
.mono { font-family: var(--font-mono); font-size: 13px; overflow-wrap: anywhere; }
.srv .feat { padding: 16px var(--row-x) 14px; }
/* FlowLine is margin: 0; the mockup's flow sits 10px under the segment. */
.srv .feat .flow { margin-top: 10px; }
.srv .row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  min-height: 54px;
  padding: 10px var(--row-x);
  position: relative;
  border-top: 1px solid var(--line);
}
.srv .row .tx { flex: 1; min-width: 0; }
.srv .row .tx b { display: block; font-size: 14.5px; font-weight: 600; line-height: 1.4; }
.srv .row .tx small { display: block; font-size: 13px; line-height: 1.45; color: var(--ink-2); overflow-wrap: anywhere; }
.srv .row .end { font-size: 13px; color: var(--ink-2); white-space: nowrap; }
.srv .row > svg { width: 20px; height: 20px; flex-shrink: 0; color: var(--ink-2); }
.srv .row.stack { flex-direction: column; align-items: stretch; gap: 6px; padding-block: 12px; }
.srv .row.stack label { font-size: 13.5px; font-weight: 600; }
.srv .row.stack label i { font-style: normal; font-weight: 400; color: var(--ink-2); }
.srv .row.stack .hint { margin: 0; font-size: 13px; line-height: 1.5; color: var(--ink-2); }
/* The first row of a card sits under its rounded top: no hairline. */
.srv > .row:first-child { border-top: 0; }
.srv .dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; border: 2px solid var(--ink-3); }
.srv .dot.warn { border-color: var(--warn); }
.warnline { display: flex; gap: 9px; align-items: flex-start; }
.warnline .dot { margin-top: 5px; }
.srv input.mono { min-height: 42px; background: var(--bg); }
.inl { display: flex; align-items: center; gap: 8px; min-width: 0; }
.inl > :first-child { flex: 1; min-width: 0; }
/* `.sec`, not `.srv`: the Sync section's rows carry the same link. */
.sec .link {
  border: 0;
  background: none;
  padding: 6px 8px;
  margin: -6px -8px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--accent-2);
  white-space: nowrap;
  text-decoration: underline;
  text-decoration-color: transparent;
  text-underline-offset: 3px;
}
.sec .link:hover:not(:disabled) { text-decoration-color: currentColor; }
/* The address list: a disclosure inside the card, rows under it. */
details.more { border-top: 1px solid var(--line); }
details.more > summary { list-style: none; cursor: pointer; }
details.more > summary.row { border-top: 0; }
details.more > summary::-webkit-details-marker { display: none; }
details.more > summary > svg { transition: transform .2s; }
details.more[open] > summary > svg { transform: rotate(90deg); }
.knl > .row, .knl > .kn-note { border-top: 1px solid var(--line); }
.knl .kn .tx b { font-family: var(--font-mono); font-size: 13px; font-weight: 500; overflow-wrap: anywhere; }
.kn-note { margin: 0; padding: 10px var(--row-x) 14px; font-size: 13px; line-height: 1.5; color: var(--ink-2); }

/* The Sync section — settings [data-sec="sync"]. */
.sync-card .feat { padding: 16px var(--row-x) 14px; }
/* FlowLine is margin: 0; the mockup's flow sits 10px under the card top. */
.sync-card .feat .flow { margin-top: 10px; }
/* The disclosure (mockup .disc + dl.facts + .acts) uses the global
   .disc / .acts / .btn in style.css. */
/* The diagnostics fold: a row-shaped summary (mockup details.more). */
.sync-diag { margin-top: 16px; }
.sync-diag > summary { display: flex; align-items: center; gap: 12px; min-height: 54px; padding: 10px var(--row-x); }
.sync-diag > summary > .tx { flex: 1; min-width: 0; }
.sync-diag > summary b { display: block; font-size: 14.5px; font-weight: 600; line-height: 1.4; }
.sync-diag > summary > svg { width: 20px; height: 20px; flex-shrink: 0; color: var(--ink-2); }

/* The Privacy section — settings [data-sec="privacy"]. */
/* A destination's dot: the flow lines' dot, in a row's own shell. */
.priv .dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; border: 2px solid var(--ink-3); }
.priv .dot.own { border-color: var(--ok); background: var(--ok); }
.priv .dot.warn { border-color: var(--warn); }
.priv .end > svg { width: 20px; height: 20px; color: var(--ink-2); }

/* Sections that keep their old (pre-v5) markup until a later unit. */
.sync-diag-list { margin: .5em 0; padding-left: 1.2em; }
.sync-diag-line { word-break: break-all; }
.sync-qr { display: block; width: 240px; margin: 8px auto; }
.sync-scan-video { display: block; width: 100%; max-width: 320px; margin: 8px auto; }

@media (max-width: 720px) {
  .srv input.mono { min-height: 48px; font-size: 16px; }
  .srv .row { min-height: 60px; }
  .sync-diag > summary { min-height: 60px; }
  .sec .link { padding: 12px 8px; margin: -12px -8px; }
  .icon-btn { width: 44px; height: 44px; }
  .gs-nav { grid-area: 1 / 1; background: var(--bg); border: 0; }
  .gs-nav .gs-head h2 { font-size: 24px; }
  .nav-list { padding: 8px 16px calc(32px + env(safe-area-inset-bottom)); }
  .nav-group { background: var(--bg-raised); border: 1px solid var(--line); border-radius: 14px; overflow: hidden; }
  .nav-group + .nav-group { margin-top: 16px; padding-top: 0; }
  .nav-item { padding: 11px 14px 11px 16px; gap: 14px; min-height: 62px; border-radius: 0; }
  .nav-item + .nav-item { border-top: 1px solid var(--line); }
  .nav-item[aria-current] { background: none; }
  .nav-item[aria-current] > svg:first-child { color: var(--ink-2); }
  .nav-item .chev { display: block; width: 16px; }
  .nav-item b { font-size: 15.5px; }
  .nav-item em { font-size: 13.5px; }
  .gs-main {
    grid-area: 1 / 1;
    z-index: 1;
    transform: translateX(102%);
    visibility: hidden;
    transition: transform .28s cubic-bezier(.3, .8, .3, 1), visibility 0s .28s;
  }
  /* A section slides over the list: the frame's `sec-open` class. */
  .gs.sec-open .gs-main { transform: none; visibility: visible; transition: transform .28s cubic-bezier(.3, .8, .3, 1); }
  .gs-main .gs-head h2 { font-size: 18px; }
}
</style>
