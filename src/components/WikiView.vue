<!--
  Wiki view: the project's
  notes — entry list (active project + root namespaces) and the Markdown
  document.

  View mode is the default (rendered Markdown); "Edit" switches to the
  textarea, where Save/Cancel replace it (Escape asks when the draft
  changed). Revisions are browsable and restorable. "New note"
  creates the entry immediately and opens it in edit mode — a note
  abandoned before saving stays as an empty "Untitled" note (visible,
  deletable; no hidden state).

  W3: ONE edit state (the mockup's `edit`), id null = a new entry, which
  is created on Save only — no row is written before it. Embedded images
  are shortened in the textarea ("(embedded-image-1") and put back byte
  for byte on Save and in the preview.

  E-1 (AUDIT): the draft belongs to the entry opened in edit mode — Save
  writes to the id captured when the editor opened, never to the
  selected entry. Every way out (other entry, back, close, project
  switch, new entry, Cancel, Escape) goes through one guard: Continue
  stays in the editor, Discard drops the draft, Save saves then
  exits. A project switch that takes the edited entry (or a new entry's
  target namespace) out of scope drops the edit state — never written
  anywhere.

  Scope: every lib call receives the allowed namespaces
  (root + active project) — foreign data cannot reach this component.
  Writes are user-sourced and paged through rag.syncEntry so the search
  worker stays current.
-->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { openLayer, closeLayer } from '../lib/backStack'
import { locale, t, tf } from '../lib/i18n'
import { toast } from '../lib/toast'
import { useMediaQuery } from '../lib/useMediaQuery'
import { useProjectsStore } from '../stores/projects'
import { useSettingsStore } from '../stores/settings'
import { allowedNamespaces, createWikiEntry, deleteWikiEntry, listRevisions, listWikiEntries, updateWikiEntry } from '../lib/wiki'
import { downloadText } from '../lib/backup'
import { syncEntry } from '../lib/rag/rag'
import type { WikiRow } from '../lib/db'
import MarkdownView from './MarkdownView.vue'
import Menu from './Menu.vue'
import ModalDialog from './ModalDialog.vue'
import ProjectIcon from './ProjectIcon.vue'
import Segments from './Segments.vue'
import Icon from './Icon.vue'

const emit = defineEmits<{ (e: 'close'): void; (e: 'toggle-side'): void; (e: 'toggle-theme'): void }>()
// A tool line's link opens the wiki on a given entry. Selected once
// the list is loaded, and only if it is in scope; otherwise the wiki
// opens normally (list view). The view remounts on every open, so "once"
// is per mount.
const props = withDefaults(defineProps<{ entryId?: string | null; isDark?: boolean }>(), { entryId: null, isDark: false })
let adoptedEntry = false
const projects = useProjectsStore()
const settings = useSettingsStore()

// --- list ------------------------------------------------------------------
const namespaces = computed(() => allowedNamespaces(projects.activeId))
const entries = ref<WikiRow[]>([])
const selected = ref<string | null>(null)
const query = ref('')
const searchRef = ref<HTMLInputElement | null>(null)
/** All / This project / Clea — hidden in Clea, back to "all" on project change. */
const filter = ref<'all' | 'proj' | 'root'>('all')
watch(() => projects.activeId, () => (filter.value = 'all'))
const filterOptions = computed(() => [
  { value: 'all', label: t('wiki.filterAll') },
  { value: 'proj', label: t('wiki.filterProject') },
  { value: 'root', label: t('wiki.filterRoot') },
])

async function load() {
  entries.value = await listWikiEntries(namespaces.value)
  if (!adoptedEntry) {
    adoptedEntry = true
    if (props.entryId && entries.value.some((e) => e.id === props.entryId)) selected.value = props.entryId
  }
  // The assistant (a tool) or another project switch may have made the
  // selection fall out of scope: back to the list. The editor cannot
  // follow into another scope: if the edited entry left (or, for a new
  // entry, its target namespace), the edit state is dropped — never
  // written anywhere.
  const inScope = (id: string) => entries.value.some((e) => e.id === id)
  if (selected.value && !inScope(selected.value)) selected.value = null
  const ed = edit.value
  if (ed && ((ed.id !== null && !inScope(ed.id)) || (ed.id === null && !namespaces.value.includes(ed.ns)))) {
    edit.value = null
  }
  autoSelect()
}
onMounted(load)
// "The wiki follows the active project" — same scope rule as the mockup.
watch(namespaces, load)

const current = computed(() => entries.value.find((e) => e.id === selected.value) ?? null)
const isMobile = useMediaQuery('(max-width: 720px)')
/** (mockup init + project switch + resize): on a desktop, an empty
 *  selection opens the first visible entry; a phone opens the list alone. */
function autoSelect() {
  if (isMobile.value || selected.value || edit.value) return
  selected.value = visible.value[0]?.id ?? null
}
watch(isMobile, (m) => { if (!m) autoSelect() })
// Most recently updated first; search covers title, content (without
// embedded images) and tags — the mockup renderItems().
const visible = computed(() => {
  const q = query.value.trim().toLowerCase()
  return [...entries.value]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .filter(
      (e) =>
        (filter.value === 'all' || (filter.value === 'root') === (e.namespace === 'root')) &&
        (e.title + ' ' + e.content.replace(/\(data:[^)]*\)/g, '') + ' ' + e.tags.join(' '))
          .toLowerCase()
          .includes(q),
    )
})

function clearSearch() {
  query.value = ''
  searchRef.value?.focus()
}

const scopeText = computed(() =>
  projects.activeId === 'root' ? 'Clea' : tf('wiki.scope', { project: projects.active?.name ?? '' }),
)

// The mockup's strip(): content without code blocks, formulas, image data,
// tables and Markdown marks.
const strip = (s: string) =>
  s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\|.*$/gm, ' ')
    .replace(/[#>*`$|]|\[[ x]\]|^- /gm, '')
    .replace(/\\[()]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
const snippet = (e: WikiRow) => strip(e.content).slice(0, 140) || t('wiki.emptyEntry')

/** The mockup's ago(), in the UI language. */
function ago(ts: number): string {
  const d = Date.now() - ts
  if (d < 60_000) return t('wiki.justNow')
  if (d < 3_600_000) return tf('wiki.minAgo', { n: Math.round(d / 60_000) })
  if (d < 86_400_000) return tf('wiki.hAgo', { n: Math.round(d / 3_600_000) })
  if (d < 2 * 86_400_000) return t('wiki.yesterday')
  const date = new Date(ts)
  return date.toLocaleDateString(locale(), {
    day: 'numeric',
    month: 'long',
    ...(date.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }),
  })
}
const meta = (e: WikiRow) =>
  `${ago(e.updatedAt)}, ${t('wiki.by')} ${e.source === 'assistant' ? t('wiki.byAssistant') : t('wiki.byYou')}`

const nsName = (id: string) => projects.projects.find((p) => p.id === id)?.name ?? id

/** one note as a standalone Markdown file (front matter + content). */
function exportMd(row: WikiRow) {
  const lines = [
    '---',
    `title: ${row.title}`,
    ...(row.tags.length ? [`tags: [${row.tags.join(', ')}]`] : []),
    ...(row.summary ? [`summary: ${row.summary}`] : []),
    `namespace: ${nsName(row.namespace)}`,
    `updated: ${new Date(row.updatedAt).toISOString().slice(0, 10)}`,
    `source: ${row.source}`,
    '---',
    '',
    row.content,
  ]
  const safe = row.title.replace(/[^\w\p{L}\- ]/gu, '').trim().replace(/\s+/g, '-').slice(0, 60)
  downloadText(`${safe || row.id}.md`, lines.join('\n'), 'text/markdown')
}
function exportEntry() {
  const e = current.value
  if (!e) return
  exportMd(e)
  toast(t('wiki.exported'))
}

// The derived backlog, made visible: entries whose vectors are missing,
// from another model, or in the previous single-`vector` shape. Shown
// only when an embeddings model is configured.
const pending = computed(() => {
  const model = settings.settings.embeddingsModel
  if (!model) return 0
  return entries.value.filter(
    (e) => !e.embedding || e.embedding.model !== model || !Array.isArray(e.embedding.vectors),
  ).length
})

// --- edit mode (one edit state; it belongs to its entry) -----------------
/** The mockup's `edit`: `id` null = a new entry, created on Save only.
 *  `imgs` holds the embedded data: URLs replaced by a placeholder when the
 *  editor opened (the mockup's short/full). */
interface EditState {
  id: string | null
  title: string
  content: string
  t0: string
  c0: string
  imgs: string[]
  /** The placeholder word, frozen when the editor opened: a language
   *  switch meanwhile must not orphan the images. */
  lbl: string
  ns: string
  n0: string
  tab: 'write' | 'view'
}
const edit = ref<EditState | null>(null)
const editing = computed(() => edit.value !== null)
const titleRef = ref<HTMLInputElement | null>(null)
const taRef = ref<HTMLTextAreaElement | null>(null)
const titleError = ref(false)
const dirty = computed(() => {
  const e = edit.value
  return !!e && (e.title !== e.t0 || e.content !== e.c0 || (e.id === null && e.ns !== e.n0))
})
const modeOptions = computed(() => [
  { value: 'write', label: t('wiki.write') },
  { value: 'view', label: t('wiki.preview') },
])
/** A new entry outside Clea: where it is saved. */
const saveInOptions = computed(() => [
  { value: projects.activeId, label: t('wiki.filterProject') },
  { value: 'root', label: t('wiki.filterRoot') },
])

/** The mockup's short(): "(data:image/…" → "(embedded-image-N" (the data
 *  kept in `imgs`, 1-based, as pushed). */
function shortContent(text: string, imgs: string[], lbl: string): string {
  return text.replace(/\(data:image\/[^\s)]+/g, (m) => `(${lbl}-${imgs.push(m.slice(1))}`)
}
/** The mockup's full(): put them back byte for byte (Save, preview). */
function fullContent(text: string, imgs: string[], lbl: string): string {
  return text.replace(new RegExp(`\\(${lbl}-(\\d+)`, 'g'), (m, k) => (imgs[Number(k) - 1] ? '(' + imgs[Number(k) - 1] : m))
}
const preview = computed(() => {
  const e = edit.value
  return e ? fullContent(e.content, e.imgs, e.lbl) || t('wiki.emptyPreview') : ''
})

function startEdit(row: WikiRow) {
  rev.value = null
  const imgs: string[] = []
  const lbl = t('wiki.embedImg')
  const c = shortContent(row.content, imgs, lbl)
  edit.value = {
    id: row.id, title: row.title, content: c, t0: row.title, c0: c,
    imgs, lbl, ns: row.namespace, n0: row.namespace, tab: 'write',
  }
  selected.value = row.id
  titleError.value = false
  // nextTick (not rAF): the focus must land in the current task so a
  // later blur() really blurs (style tests blur right after the click).
  // The mockup's startEdit: caret at the start, no scroll — the title
  // stays in view (a caret at the end scrolled the pane to the bottom).
  void nextTick(() => { taRef.value?.focus({ preventScroll: true }); taRef.value?.setSelectionRange(0, 0) })
}

/** "New entry": the editor opens with `id: null` — the row is
 *  written on Save, not before. */
function newEntry() {
  const open = () => {
    rev.value = null
    edit.value = {
      id: null, title: '', content: '', t0: '', c0: '', imgs: [], lbl: t('wiki.embedImg'),
      ns: projects.activeId, n0: projects.activeId, tab: 'write',
    }
    titleError.value = false
    void nextTick(() => titleRef.value?.focus())
  }
  if (edit.value) guardExit(open)
  else open()
}

// --- the one guard for every exit of edit mode -------------------------------
let pendingExit: (() => void) | null = null
const askExit = ref(false)

function guardExit(next: () => void) {
  if (!edit.value) return next()
  if (!dirty.value) {
    edit.value = null
    return next()
  }
  pendingExit = next
  askExit.value = true
}

/** "Continuer": close the sheet and STAY in the editor, nothing else. */
function onExitKeep() {
  askExit.value = false
  pendingExit = null
}
/** "Abandonner": drop the draft, then do the exit. */
function onExitDiscard() {
  askExit.value = false
  const next = pendingExit
  pendingExit = null
  edit.value = null
  next?.()
}
/** "Save": save; if the save succeeds, do the exit. */
function onExitSave() {
  askExit.value = false
  const next = pendingExit
  pendingExit = null
  void saveEdit().then((ok) => ok && next?.())
  // A failed save keeps the user in edit mode with the draft intact.
}

async function saveEdit(): Promise<boolean> {
  const e = edit.value
  if (!e) return false
  if (!e.title.trim()) {
    titleError.value = true
    titleRef.value?.focus()
    return false
  }
  // Write to `edit.id` (captured when the editor opened), never to
  // the selected entry. A new entry is created in `edit.ns` — 'root'
  // creates in Clea.
  const content = fullContent(e.content, e.imgs, e.lbl)
  const title = e.title.trim()
  try {
    if (e.id === null) {
      const row = await createWikiEntry(e.ns, { title, content, source: 'user' })
      selected.value = row.id
      void syncEntry(row.id)
    } else {
      await updateWikiEntry(e.id, namespaces.value, { title, content, source: 'user' })
      void syncEntry(e.id)
    }
  } catch {
    return false
  }
  edit.value = null
  toast(t('wiki.saved'))
  await load()
  void refreshRevisions() // a save stores the previous version
  return true
}

function cancelEdit() {
  guardExit(() => {})
}
/** Ctrl/Cmd+S saves when dirty (the mockup's keydown). */
function onEditorKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && dirty.value) {
    e.preventDefault()
    void saveEdit()
  }
}

function selectEntry(id: string) {
  if (edit.value) {
    // The editor is open: another row is only reachable through the guard,
    // the same row is a no-op (the draft is bound to its entry).
    if (edit.value.id !== id) guardExit(() => { selected.value = id; edit.value = null })
    return
  }
  if (entries.value.some((x) => x.id === id)) selected.value = id
}

/** The mockup's goBack(): one level up — a version read → the entry;
 *  the editor → through the guard (a new entry has no row to land on,
 *  it goes back to the list); an entry → the list. */
function stepUp() {
  if (rev.value) rev.value = null
  else if (edit.value) guardExit(() => {})
  else selected.value = null
}
/** The doc-bar back button (phone): the same one level as Back. A
 *  self-close: the layer's entry goes away through the watcher, not here. */
function backToDoc() {
  stepUp()
}

function closeWiki() {
  guardExit(() => emit('close'))
}

// --- phone Back: one layer above the wiki's own (ChatLayout's) while
// the doc pane is shown; none on desktop (the pane is always shown there).
// A resize phone↔desktop simply closes/opens it through the same watcher.
const docOpen = computed(() => isMobile.value && (!!current.value || editing.value))
let docBackToken = -1
/** Runs only on a user Back: the layer's entry was just consumed, so a
 *  close here must not back() again. stepUp leaves the doc open (a
 *  version or the editor resolves to the entry, or the guard sheet opens
 *  above it): re-register a fresh entry BEFORE the next render (the
 *  guardClose pattern), so the next Back still has one. */
const docClose = () => {
  stepUp()
  if (current.value || edit.value) {
    closeLayer(docBackToken) // consumed: splice the dead slot
    docBackToken = openLayer(docClose)
  }
}
watch(docOpen, (open) => {
  if (open) docBackToken = openLayer(docClose)
  else if (docBackToken >= 0) { closeLayer(docBackToken); docBackToken = -1 }
}, { flush: 'sync' })
onBeforeUnmount(() => { if (docBackToken >= 0) closeLayer(docBackToken) })

// --- create / delete ---------------------------------------------------------

const askDelete = ref(false)
async function confirmDelete() {
  const e = current.value
  askDelete.value = false
  if (!e) return
  if (edit.value?.id === e.id) edit.value = null
  await deleteWikiEntry(e.id, namespaces.value)
  void syncEntry(e.id)
  selected.value = null
  await load() // desktop: re-selects the first visible entry; phone: none
  toast(t('wiki.deleted'))
}

// --- revisions ----------------------------------------------------------
// The mockup's `rev`: a version read in full in the doc pane under its
// banner, or null. Cleared on selection change, on editor open, and on
// "Back to the current one" (and by Escape, below).
const rev = ref<{ title: string; content: string; ts: number } | null>(null)
const revOpen = ref(false)
// The "…" menu shows the revision count of the selected entry; reloaded
// on selection changes and after a save/restore (both change the history).
const revCount = ref(0)
async function refreshRevisions() {
  const e = current.value
  revCount.value = e ? (await listRevisions(e.id, namespaces.value)).length : 0
}
watch(selected, () => {
  rev.value = null
  void refreshRevisions()
})
const revisions = ref<Array<{ title: string; content: string; ts: number }>>([])
async function openRevisions() {
  const e = current.value
  if (!e) return
  // listRevisions is oldest first; the sheet (like the mockup) lists newest first.
  revisions.value = (await listRevisions(e.id, namespaces.value)).reverse()
  revOpen.value = true
}
/** A sheet row: close the sheet and read that version in the doc pane. */
function readRevision(r: { title: string; content: string; ts: number }) {
  revOpen.value = false
  rev.value = r
}
/** "Back to the current one". */
function backToCurrent() {
  rev.value = null
}
/** "Restaurer": updateWikiEntry snapshots the current version as a
 *  revision by itself. */
async function restoreRevision() {
  const e = current.value
  const r = rev.value
  if (!e || !r) return
  await updateWikiEntry(e.id, namespaces.value, { title: r.title, content: r.content, source: 'user' })
  void syncEntry(e.id)
  rev.value = null
  await load()
  toast(t('wiki.restored'))
  void refreshRevisions()
}
// The mockup's keydown: Escape leaves the version first. The phone Back
// goes through history, which is not wired here.
watch(rev, (r) => {
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && rev.value) rev.value = null
  }
  if (r) document.addEventListener('keydown', onKey, true)
  else document.removeEventListener('keydown', onKey, true)
})
const moreOpen = ref(false)
// The mockup's revision dates, in the UI locale (sheet row / banner).
const revRowDate = (ts: number) =>
  new Date(ts).toLocaleString(locale(), { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
const revDate = (ts: number) =>
  new Date(ts).toLocaleDateString(locale(), { day: 'numeric', month: 'long' })
</script>

<template>
  <main class="main wiki" :class="{ 'doc-open': docOpen }" data-testid="wiki">
    <header class="topbar w-head">
      <!-- Same rule as the chat topbar: hidden while the sidebar is open
           (.app:not(.side-collapsed) .menu-btn), the way back once folded. -->
      <button
        class="icon-btn menu-btn"
        type="button"
        data-testid="menu-btn"
        :aria-label="t('sidebar.toggle')"
        @click="emit('toggle-side')"
      >
        <Icon name="panel" />
      </button>
      <button class="icon-btn" type="button" data-testid="wiki-back" :aria-label="t('wiki.backToChat')" @click="closeWiki">
        <Icon name="chevron-left" />
      </button>
      <div class="tt">
        <h1>{{ t('wiki.title') }}</h1>
        <small class="wiki-sub" data-testid="wiki-scope"><ProjectIcon :id="projects.activeId" /><span class="clip">{{ scopeText }}</span></small>
      </div>
      <span class="sp" aria-hidden="true"></span>
      <button class="icon-btn" type="button" data-testid="wiki-theme" :aria-label="t('chat.theme')" :title="t('chat.theme')" @click="emit('toggle-theme')">
        <!-- sun (shown in dark) / moon (shown in light), as the chat's theme button -->
        <Icon v-if="isDark" name="sun" />
        <Icon v-else name="moon" />
      </button>
      <button class="btn" type="button" data-testid="wiki-new" :aria-label="t('wiki.new')" @click="newEntry">
        <Icon name="plus" />
        <span>{{ t('wiki.new') }}</span>
      </button>
    </header>

    <div class="w-cols" :class="{ 'in-doc': !!current || editing }">
      <section class="w-list" data-testid="wiki-list">
        <div class="w-tools">
          <div class="find">
            <Icon name="search" />
            <input
              v-model="query"
              ref="searchRef"
              type="search"
              data-testid="wiki-search"
              :placeholder="t('wiki.search')"
              :aria-label="t('wiki.search')"
              autocomplete="off"
            />
            <button v-if="query" class="icon-btn" type="button" data-testid="wiki-search-clear" :aria-label="t('wiki.clearSearch')" @click="clearSearch">
              <Icon name="close" />
            </button>
          </div>
          <Segments
            v-if="projects.activeId !== 'root'"
            data-testid="wiki-filter"
            :label="t('wiki.show')"
            :options="filterOptions"
            v-model="filter"
          />
        </div>
        <div class="w-scroll">
          <button
            v-for="e in visible"
            :key="e.id"
            type="button"
            class="we"
            data-testid="wiki-entry"
            :aria-current="e.id === selected ? 'true' : undefined"
            @click="selectEntry(e.id)"
          >
            <!-- Namespace icon, only outside root (there, everything is root). -->
            <ProjectIcon v-if="projects.activeId !== 'root'" :id="e.namespace" data-testid="wiki-ns-icon" :title="nsName(e.namespace)" />
            <span class="tx"><b>{{ e.title }}</b><span class="sn">{{ snippet(e) }}</span><span class="mt2">{{ meta(e) }}</span></span>
          </button>
          <p v-if="visible.length === 0" class="none" data-testid="wiki-no-results">
            {{ query.trim() ? tf('wiki.noMatch', { q: query.trim().toLowerCase() }) : t('wiki.none') }}
          </p>
          <p v-if="pending > 0" class="w-note" data-testid="wiki-pending">
            <span class="dot warn"></span>{{ pending > 1 ? tf('wiki.pendingMany', { n: pending }) : t('wiki.pendingOne') }}
          </p>
        </div>
      </section>

      <!-- The doc pane. Read mode is the mockup's renderDoc(); edit
           mode its renderEdit() (bar + .d-in + the .gs-foot foot). -->
      <section class="w-doc" data-testid="wiki-doc">
        <!-- The editor. A new entry (id null) writes nothing before
             Save; embedded images are placeholders in the textarea. -->
        <template v-if="edit">
          <div class="d-bar">
            <button class="icon-btn only-m" type="button" data-testid="wiki-doc-back" :aria-label="t('wiki.backToList')" @click="backToDoc">
              <Icon name="chevron-left" />
            </button>
            <b>{{ edit.id ? t('wiki.editTitle') : t('wiki.new') }}</b>
          </div>
          <div class="d-scroll" @keydown="onEditorKey">
            <div class="d-in">
              <input
                v-model="edit.title"
                ref="titleRef"
                class="e-title"
                data-testid="wiki-title-input"
                type="text"
                maxlength="160"
                :placeholder="t('wiki.titlePh')"
                :aria-label="t('wiki.titlePh')"
                autocomplete="off"
                :aria-invalid="titleError ? 'true' : undefined"
                @input="titleError = false"
                @keydown.esc="cancelEdit"
              />
              <p v-if="titleError" class="err" role="alert">{{ t('wiki.titleRequired') }}</p>
              <div class="e-row">
                <Segments data-testid="wiki-mode" :label="t('wiki.mode')" :options="modeOptions" v-model="edit.tab" />
                <!-- A new entry outside Clea: where it is saved. -->
                <Segments v-if="edit.id === null && projects.activeId !== 'root'" data-testid="wiki-save-in" :label="t('wiki.saveIn')" :options="saveInOptions" v-model="edit.ns" />
              </div>
              <textarea
                v-model="edit.content"
                ref="taRef"
                class="e-ta"
                data-testid="wiki-content-input"
                v-show="edit.tab === 'write'"
                :aria-label="t('wiki.contentLabel')"
                spellcheck="true"
                :placeholder="t('wiki.contentPh')"
                @keydown.esc="cancelEdit"
              />
              <MarkdownView v-if="edit.tab === 'view'" :text="preview" />
            </div>
          </div>
          <div class="gs-foot">
            <p data-testid="wiki-status">{{ dirty ? t('wiki.unsaved') : '' }}</p>
            <button class="btn" type="button" data-testid="wiki-cancel" @click="cancelEdit">{{ t('chat.cancel') }}</button>
            <button class="btn cta" type="button" data-testid="wiki-save" :disabled="!dirty" @click="saveEdit">{{ t('wiki.save') }}</button>
          </div>
        </template>
        <div v-else-if="!current" class="d-none">
          <p>{{ t('wiki.empty') }}</p>
        </div>
        <template v-else>
          <div class="d-bar">
            <!-- Mobile: back to the list (hidden on desktop by CSS). While
                 a version is read, the bar holds it alone (no Modifier / …). -->
            <button class="icon-btn only-m" type="button" data-testid="wiki-doc-back" :aria-label="t('wiki.backToList')" @click="backToDoc">
              <Icon name="chevron-left" />
            </button>
            <template v-if="!rev">
            <span class="sp" aria-hidden="true"></span>
            <button class="btn" type="button" data-testid="wiki-edit" @click="startEdit(current)">
              <Icon name="pencil" />
              <span>{{ t('wiki.edit') }}</span>
            </button>
            <Menu
              :model-value="moreOpen"
              :label="current.title"
              align="right"
              @update:model-value="moreOpen = $event"
            >
              <template #trigger>
                <button class="icon-btn" type="button" data-testid="wiki-more" :aria-label="t('wiki.more')" aria-haspopup="menu">
                  <Icon name="dots" stroke-width="2.8" />
                </button>
              </template>
              <div class="mg">
                <button class="mi" role="menuitem" type="button" data-testid="wiki-revisions" @click="moreOpen = false; openRevisions()">
                  <Icon name="history" />
                  <span class="tx">{{ t('wiki.revisions') }}<small>{{ revCount === 0 ? t('wiki.noRevisionsShort') : tf(revCount === 1 ? 'wiki.versionOne' : 'wiki.versionMany', { n: revCount }) }}</small></span>
                </button>
                <button class="mi" role="menuitem" type="button" data-testid="wiki-export" @click="moreOpen = false; exportEntry()">
                  <Icon name="download" />
                  <span class="tx">{{ t('wiki.exportMd') }}</span>
                </button>
              </div>
              <div class="mg">
                <button class="mi bad" role="menuitem" type="button" data-testid="wiki-delete" @click="moreOpen = false; askDelete = true">
                  <Icon name="bin" />
                  <span class="tx">{{ t('wiki.delete') }}</span>
                </button>
              </div>
            </Menu>
            </template>
          </div>
          <!-- A version read in full, under its banner (mockup .banner). -->
          <div v-if="rev" class="banner">
            <p>{{ tf('wiki.revBanner', { date: revDate(rev.ts) }) }}</p>
            <button class="btn" type="button" @click="backToCurrent">{{ t('wiki.revBack') }}</button>
            <button class="btn cta" type="button" data-testid="wiki-restore" @click="restoreRevision">{{ t('wiki.restore') }}</button>
          </div>
          <div class="d-scroll">
            <article class="d-in">
              <h2 class="d-title" tabindex="-1">{{ rev ? rev.title : current.title || t('wiki.untitled') }}</h2>
              <p class="d-meta">
                <span><ProjectIcon :id="current.namespace" /><span class="clip">{{ nsName(current.namespace) }}</span></span>
                <span v-if="!rev">{{ tf('wiki.modifiedBy', { ago: ago(current.updatedAt), who: current.source === 'assistant' ? t('wiki.byAssistant') : t('wiki.byYou') }) }}</span>
              </p>
              <ul v-if="!rev && current.tags.length" class="tags" aria-label="Tags">
                <li v-for="tag in current.tags" :key="tag">{{ tag }}</li>
              </ul>
              <div class="d-body">
                <MarkdownView :text="rev ? rev.content : current.content || t('wiki.emptyBody')" />
              </div>
            </article>
          </div>
        </template>
      </section>
    </div>

    <!-- Guard: one dialog for every exit of edit mode with a changed
         draft. Continue stays in the editor; Discard drops the draft,
         Save saves (to the entry the editor opened) then exits. -->
    <ModalDialog
      v-if="askExit"
      :title="t('wiki.unsavedTitle')"
      :text="tf('wiki.unsavedText', { title: edit?.title.trim() || t('wiki.new') })"
      :cancel-label="t('wiki.continue')"
      :middle-label="t('wiki.discard')"
      :confirm-label="t('wiki.save')"
      data-testid="wiki-unsaved-modal"
      @confirm="onExitSave"
      @middle="onExitDiscard"
      @cancel="onExitKeep"
    />

    <!-- House rule: deletion goes through the custom modal, never confirm().
         W2 wording (askDel): the entry's own title, a sentence for Clea's
         entries, and the assistant consequence. -->
    <ModalDialog
      v-if="askDelete"
      :title="t('wiki.deleteTitle')"
      :confirm-label="t('wiki.delete')"
      :cancel-label="t('chat.cancel')"
      data-testid="wiki-delete-modal"
      danger
      @confirm="confirmDelete"
      @cancel="askDelete = false"
    >
      <p class="modal-text">
        {{ tf('wiki.deleteText', { title: current?.title ?? '' }) }} <template v-if="current?.namespace === 'root'">{{ t('wiki.deleteRootA') }}<b>{{ t('wiki.deleteRootB') }}</b>{{ t('wiki.deleteRootC') }}</template> {{ t('wiki.deleteEnd') }}
      </p>
    </ModalDialog>

    <!-- The revisions sheet (mockup revisions()). One action: Close
         (the confirm button with the close label; the sheet has no confirm).
         A row closes the sheet and reads that version in the doc pane. -->
    <ModalDialog
      v-if="revOpen"
      :title="t('wiki.revisions')"
      :confirm-label="t('common.close')"
      data-testid="wiki-revisions-modal"
      @confirm="revOpen = false"
      @cancel="revOpen = false"
    >
      <template v-if="revisions.length">
        <p class="modal-text">{{ t('wiki.revKept') }}</p>
        <div class="rev">
          <button v-for="(r, i) in revisions" :key="i" class="mi" type="button" data-testid="wiki-revision" @click="readRevision(r)">
            <Icon name="history" />
            <span class="tx">{{ r.title }}<small>{{ revRowDate(r.ts) }}</small></span>
            <Icon name="chevron-right" />
          </button>
        </div>
      </template>
      <p v-else class="modal-text">{{ t('wiki.noRevisions') }}</p>
    </ModalDialog>
  </main>
</template>
