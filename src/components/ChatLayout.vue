<!--
  ChatLayout: the app frame (v1 bars, e2e/mockups/bars.html):
  a collapsible sidebar, a scrim and the main column.

  Two independent states:
   - desktop: the sidebar slides out (margin-left); DEFAULT OPEN, the
     sidebar's own button collapses/expands it;
   - narrow screens: the sidebar is a sliding overlay + scrim, DEFAULT
     CLOSED, toggled by the topbar panel button.
  (`.app.side-collapsed` = hidden on both, for one shared CSS rule.)

  It also owns the frame-level state that BOTH bars reach:
   - the confidential-leave guard (v1): leaving a confidential
     conversation with messages asks — save / leave without saving / stay;
     every exit path of the sidebar and the topbar funnels through it;
   - the explicit "save this conversation" confirm (from the title menu
     and the "…" menu);
   - the all-projects sheet (search above 8, per-row settings buttons);
   - the conversation rename/delete and new-project dialogs (moved here
     from the sidebar so the topbar's context menu can open the same ones)
     and the project deletion the project settings panel (ProjectSettings)
     asks for.

  The light/dark theme lives in lib/theme.ts (persisted; html[data-theme]):
  the topbar and the wiki buttons switch it here, the settings panel
  previews it and can put it back.
-->
<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { t, tf } from '../lib/i18n'
import { openLayer, closeLayer } from '../lib/backStack'
import { toast } from '../lib/toast'
import { useMediaQuery, useMediaQuerySync } from '../lib/useMediaQuery'
import { useChatStore } from '../stores/chat'
import { useProjectsStore } from '../stores/projects'
import { useSettingsStore } from '../stores/settings'
import { theme, initTheme, toggleTheme } from '../lib/theme'
import Sidebar from './Sidebar.vue'
import ChatView from './ChatView.vue'
import WikiView from './WikiView.vue'
import ModalDialog from './ModalDialog.vue'
import ProjectSettings from './ProjectSettings.vue'
import ProjectIcon from './ProjectIcon.vue'
import Icon from './Icon.vue'

const isMobile = useMediaQuery('(max-width: 720px)')
const mobileOpen = ref(false)
const desktopCollapsed = ref(false)
/** the wiki replaces the chat area while open (mockup behavior).
 *  It follows the active project on its own (see WikiView). */
const wikiOpen = ref(false)
/** A tool line's link opens the wiki on THIS entry (undefined = the
 *  usual open, list view). Fresh per open: WikiView remounts on wikiOpen. */
const wikiEntryId = ref<string | null>(null)
const props = defineProps<{
  /** The app settings screen is on top of us (we are hidden): the hidden
   *  chat must not react to keys. */
  inert?: boolean
}>()
const emit = defineEmits<{ (e: 'open-settings'): void }>()

const sideCollapsed = () => (isMobile.value ? !mobileOpen.value : desktopCollapsed.value)

/** Sidebar's own button: open/close on mobile, collapse/expand on desktop. */
function toggleSide() {
  if (isMobile.value) mobileOpen.value = !mobileOpen.value
  else desktopCollapsed.value = !desktopCollapsed.value
}

function openWiki(entryId?: string) {
  wikiEntryId.value = entryId ?? null
  mobileOpen.value = false // on narrow screens the sidebar is an overlay;
  wikiOpen.value = true // close first so its entry is adopted, not orphaned
}

// --- phone Back: one history entry per open layer ----------------------------
// Back closes the top layer only, through its normal cancel path. The
// dialogs (ChatLayout's and everyone else's) register themselves in
// ModalDialog; the wiki and the project settings panel here; the mobile
// sidebar here too (on desktop the collapsed state is not a layer).
// sync flush: when one layer closes and another opens in the same handler,
// the close must land first so the open can adopt its entry (the default
// pre flush orders jobs by component uid, parents first — wrong here).
let sideBackToken = -1
watch(mobileOpen, (open) => {
  if (open && isMobile.value) sideBackToken = openLayer(() => { mobileOpen.value = false })
  else if (sideBackToken >= 0) { closeLayer(sideBackToken); sideBackToken = -1 }
}, { flush: 'sync' })
let wikiBackToken = -1
watch(wikiOpen, (open) => {
  if (open) wikiBackToken = openLayer(() => { wikiOpen.value = false })
  else if (wikiBackToken >= 0) { closeLayer(wikiBackToken); wikiBackToken = -1 }
}, { flush: 'sync' })

// --- stores (frame-level state shared by both bars) -------------------------
const chat = useChatStore()
const projects = useProjectsStore()
const settings = useSettingsStore()
const activeProject = computed(() => projects.active)
const activeProjectName = computed(() => activeProject.value?.name ?? t('app.name'))

// --- confidential leave guard (v1) ---------------------------------------
// Leaving a confidential conversation is never silent: with messages it
// asks (save / leave without saving / stay); empty one leaves silently.
// The pending navigation runs after the choice; the store never discards
// on its own anymore.
const leaveAsk = ref(false)
let pendingLeave: (() => void) | null = null

// While the active conversation is confidential and has messages,
// one bottom layer sits in the back stack: Back pops it and reopens the
// leave dialog — it never leaves the app silently. "Rester" only closes
// the dialog, so the guard asks again on the next Back. Saving or
// discarding (or leaving to a non-confidential conversation) turns the
// condition false and the guard's entry goes away like any layer's.
const guardNeeded = computed(() => {
  const cur = chat.activeConversation
  return !!cur?.confidential && chat.messages.length > 0
})
let guardBackToken = -1
/** The user's Back consumed the guard's only history entry (this runs
 *  only from that path): drop the dead slot and register a fresh entry
 *  BEFORE the dialog mounts, so the dialog's entry sits above the
 *  guard's. "Stay" then leaves the guard's entry in place and the
 *  next Back asks again; "Leave"/"Save" turn the condition
 *  false, the watcher removes the guard like any other layer, and a new
 *  conversation opens. */
const guardClose = () => {
  closeLayer(guardBackToken)
  guardBackToken = openLayer(guardClose)
  // Leaving lands on a new conversation of the current project, as the
  // "New conversation" button: an installed app often has no page
  // before it, so a real history.back() would leave the chat empty.
  // The next Back then leaves the app.
  guardLeave(() => { mobileOpen.value = false; void chat.createConversation(false) })
}
watch(guardNeeded, (needed) => {
  if (needed && guardBackToken < 0) guardBackToken = openLayer(guardClose)
  else if (!needed && guardBackToken >= 0) { closeLayer(guardBackToken); guardBackToken = -1 }
}, { flush: 'sync' })

/** keepWiki: a project switch keeps the wiki (now showing the new project);
 *  every other real leave closes it. The wiki closes only once the leave
 *  really happens — "Rester" leaves it exactly as it was. */
function guardLeave(next: () => void, same = false, keepWiki = false) {
  if (same) {
    mobileOpen.value = false
    return
  }
  const leave = () => {
    if (!keepWiki) wikiOpen.value = false
    next()
  }
  const cur = chat.activeConversation
  if (cur?.confidential && chat.messages.length > 0) {
    pendingLeave = leave
    leaveAsk.value = true
    return
  }
  if (cur?.confidential) chat.discardConfidential()
  leave()
}

async function leaveChoice(kind: 'save' | 'drop' | 'stay') {
  leaveAsk.value = false
  const next = pendingLeave
  pendingLeave = null
  if (kind === 'stay' || !next) return
  if (kind === 'save') {
    await chat.saveConversation()
    toast(tf('chat.savedTo', { project: activeProjectName.value }))
  } else {
    chat.discardConfidential()
  }
  next()
}

// --- explicit save (title menu / "…" menu) -----------------------------------
const saveAsk = ref(false)
const saveNote = () =>
  (projects.activeId === 'root' ? t('chat.saveNoteRoot') : t('chat.saveNoteProject'))

async function confirmSave() {
  saveAsk.value = false
  const before = chat.activeConversation
  if (!before?.confidential) return
  await chat.saveConversation()
  toast(tf('chat.savedTo', { project: activeProjectName.value }))
}

// --- all-projects sheet (v1) ----------------------------------------------------
const allOpen = ref(false)
const allQuery = ref('')
const allFiltered = computed(() => {
  const q = allQuery.value.trim().toLowerCase()
  const list = q ? projects.projects.filter((p) => p.name.toLowerCase().includes(q)) : projects.projects
  return list
})
function openAllProjects() {
  allQuery.value = ''
  allOpen.value = true
  mobileOpen.value = false
}
function chooseProject(id: string) {
  allOpen.value = false
  guardLeave(() => {
    if (id !== projects.activeId) void chat.switchProject(id)
    mobileOpen.value = false
  }, id === projects.activeId, true)
}

// --- dialogs (house rule: ModalDialog, never prompt/confirm/alert) ------------
type Dialog =
  | { kind: 'create' }
  | { kind: 'deleteConv'; id: string }
  | { kind: 'renameConv'; id: string }
  | null
const dialog = ref<Dialog>(null)
const dialogValue = ref('')
const dialogInput = ref<HTMLInputElement | HTMLTextAreaElement | null>(null)
/** "Enter a name." under the field of create / rename (role=alert). */
const dialogError = ref('')

/** Open an input dialog (create / rename) and focus the field. */
function openInputDialog(d: Exclude<Dialog, null>, initialValue: string) {
  dialog.value = d
  dialogValue.value = initialValue
  dialogError.value = ''
  void nextTick(() => dialogInput.value?.focus())
}

/** Empty name: say so under the field and keep the dialog open. */
function requireName() {
  dialogError.value = t('dialog.nameRequired')
  void nextTick(() => dialogInput.value?.focus())
}

function openCreate() {
  allOpen.value = false
  openInputDialog({ kind: 'create' }, '')
}

// --- the project settings panel (ProjectSettings.vue) ------------------------
// The panel owns its own form, footer and close guard; ChatLayout only
// opens it (sidebar gear, topbar context menu, all-projects rows) and
// carries out the deletion the panel confirms.
const settingsId = ref('')

function openSettings(id: string) {
  if (!projects.projects.some((p) => p.id === id)) return
  allOpen.value = false
  settingsId.value = id
}

/** Deleting the active project leaves the chat stranded in a dead project:
 *  back to root with a fresh conversation, through the leave guard. */
async function deleteProject(id: string) {
  const wasActive = projects.activeId === id
  settingsId.value = ''
  await projects.deleteProject(id)
  if (wasActive) guardLeave(() => void chat.switchProject('root'), false, true)
}

/** "Don't ask me again" in the delete modal: pre-checked once set. */
const noAsk = ref(false)

function removeConversation(id: string) {
  // "Don't ask me again" (chat.deleteNoAsk): straight to the delete.
  if (settings.settings.skipDeleteConfirm) {
    void chat.deleteConversation(id)
    return
  }
  noAsk.value = false
  dialog.value = { kind: 'deleteConv', id }
}

async function onDialogConfirm() {
  const d = dialog.value
  if (!d) return
  if (d.kind === 'create') {
    const name = dialogValue.value.trim()
    if (!name) return requireName()
    dialog.value = null
    const p = await projects.createProject(name)
    if (p) {
      // Creating from the sheet/side leaves whatever conversation is open:
      // that is a leave, so it goes through the guard.
      guardLeave(
        () => {
          void chat.switchProject(p.id)
          mobileOpen.value = false
        },
        false,
        true,
      )
    }
    return
  }
  if (d.kind === 'renameConv') {
    const title = dialogValue.value.trim()
    if (!title) return requireName()
    dialog.value = null
    await chat.renameConversation(d.id, title)
    return
  }
  const wasNoAsk = noAsk.value
  dialog.value = null
  if (wasNoAsk) await settings.update({ skipDeleteConfirm: true })
  await chat.deleteConversation(d.id)
}

// --- keyboard-aware app height -----------------------------------------------
// Android/Chromium: `interactive-widget=resizes-content` in the viewport meta
// makes the layout viewport shrink with the software keyboard, so 100dvh
// follows it. iOS Safari ignores that hint, so the visual viewport is
// measured and .app gets its height. Without this the composer sits under the
// keyboard until the first keystroke pans the page.
function watchViewport(): () => void {
  const vv = window.visualViewport
  if (!vv) return () => {}
  const apply = () => {
    // Pinch-zoom also shrinks the visual viewport. Sizing the app to it
    // reflows the whole layout under the user's fingers, so only the
    // keyboard (scale ~ 1) is allowed to change --app-h.
    if (vv.scale > 1.05) return
    document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`)
    // A keyboard pan scrolls the document and pushes the topbar out of view;
    // .app is a fixed-height flex column, so the document must stay at 0.
    if (window.scrollY !== 0) window.scrollTo(0, 0)
  }
  vv.addEventListener('resize', apply)
  vv.addEventListener('scroll', apply)
  apply()
  return () => {
    vv.removeEventListener('resize', apply)
    vv.removeEventListener('scroll', apply)
  }
}

let stopViewportWatch = () => {}
onMounted(() => {
  stopViewportWatch = watchViewport()
})
onUnmounted(() => {
  stopViewportWatch()
})

// --- theme (lib/theme.ts, shared with the settings panel) -------------------
const isDark = computed(() => theme.value === 'night')
initTheme(useMediaQuerySync('(prefers-color-scheme: dark)'))
</script>

<template>
  <div class="app" :class="{ 'side-collapsed': sideCollapsed() }">
    <div class="scrim" @click="mobileOpen = false" />
    <Sidebar
      @close="mobileOpen = false"
      @toggle="toggleSide"
      @open-settings="() => { mobileOpen = false; emit('open-settings') }"
      @new-conv="() => guardLeave(() => { mobileOpen = false; void chat.createConversation(false) })"
      @new-conf="() => guardLeave(() => { mobileOpen = false; void chat.createConversation(true) })"
      @open-conv="(id) => guardLeave(() => { mobileOpen = false; void chat.setActive(id) }, id === chat.activeId)"
      @switch-project="(id) => guardLeave(() => { if (id !== projects.activeId) void chat.switchProject(id); mobileOpen = false }, id === projects.activeId, true)"
      @project-settings="(id) => openSettings(id)"
      @all-projects="openAllProjects"
      @new-project="openCreate"
      @rename-conv="(conv) => openInputDialog({ kind: 'renameConv', id: conv.id }, conv.title)"
      @delete-conv="removeConversation"
      @save-conv="saveAsk = true"
    />
    <WikiView v-if="wikiOpen" :entry-id="wikiEntryId" :is-dark="isDark" @close="wikiOpen = false" @toggle-side="toggleSide" @toggle-theme="toggleTheme" />
    <ChatView
      v-else
      :is-dark="isDark"
      :side-hidden="sideCollapsed()"
      :inert="props.inert"
      @toggle-side="toggleSide"
      @toggle-theme="toggleTheme"
      @open-settings="() => emit('open-settings')"
      @open-wiki="openWiki"
      @new-conv="() => guardLeave(() => void chat.createConversation(false))"
      @save-conv="saveAsk = true"
      @rename-conv="(conv) => openInputDialog({ kind: 'renameConv', id: conv.id }, conv.title)"
      @delete-conv="removeConversation"
      @project-settings="() => openSettings(projects.activeId)"
      @switch-project="openAllProjects"
    />

    <!-- All projects (v1): the house dialog — full list, search above 8,
         per-row settings, plain "Close" + "New project" footer. -->
    <ModalDialog
      v-if="allOpen"
      :title="t('sidebar.projects')"
      :confirm-label="t('sidebar.newProject')"
      :cancel-label="t('common.close')"
      :plain="true"
      :enter-confirms="false"
      confirm-testid="all-projects-new"
      cancel-testid="all-projects-close"
      data-testid="all-projects"
      @confirm="openCreate"
      @cancel="allOpen = false"
    >
      <div v-if="projects.projects.length > 8" class="find">
        <Icon name="search" aria-hidden="true" />
        <input
          v-model="allQuery"
          type="search"
          data-testid="all-projects-search"
          :placeholder="t('projects.search')"
          :aria-label="t('projects.search')"
          autocomplete="off"
        />
      </div>
      <div class="pl">
        <p v-if="allFiltered.length === 0" class="none">{{ tf('sidebar.noResults', { q: allQuery }) }}</p>
        <div v-for="p in allFiltered" :key="p.id" class="pr-row">
          <button class="mi" type="button" :aria-pressed="p.id === projects.activeId" @click="chooseProject(p.id)">
            <ProjectIcon :id="p.id" />
            <span class="tx">{{ p.name }}</span>
            <Icon v-if="p.id === projects.activeId" name="check" class="ck-i" stroke-width="2" aria-hidden="true" />
          </button>
          <button
            class="icon-btn"
            type="button"
            data-testid="all-project-gear"
            :aria-label="t('projects.settings')"
            @click="openSettings(p.id)"
          >
            <Icon name="sliders" />
          </button>
        </div>
      </div>
      <template #confirm-icon>
        <Icon name="plus" stroke-width="2" aria-hidden="true" />
      </template>
    </ModalDialog>

    <!-- New project (name) — from the sidebar row or the sheet. -->
    <ModalDialog
      v-if="dialog?.kind === 'create'"
      :title="t('sidebar.newProject')"
      :confirm-label="t('dialog.create')"
      data-testid="modal-create"
      @confirm="onDialogConfirm"
      @cancel="dialog = null"
    >
      <div class="fld">
        <label for="modal-create-name">{{ t('dialog.nameLabel') }}</label>
        <input
          id="modal-create-name"
          ref="dialogInput"
          v-model="dialogValue"
          class="modal-input"
          type="text"
          data-testid="modal-input"
          :aria-invalid="dialogError ? 'true' : undefined"
          @input="dialogError = ''"
        />
      </div>
      <p v-if="dialogError" class="modal-err" role="alert">{{ dialogError }}</p>
    </ModalDialog>

    <!-- Rename conversation (from the "…" menu or the title menu). -->
    <ModalDialog
      v-else-if="dialog?.kind === 'renameConv'"
      :title="t('sidebar.renameConv')"
      :confirm-label="t('dialog.rename')"
      data-testid="modal-rename-conv"
      @confirm="onDialogConfirm"
      @cancel="dialog = null"
    >
      <div class="fld">
        <label for="modal-rename-title">{{ t('dialog.titleLabel') }}</label>
        <input
          id="modal-rename-title"
          ref="dialogInput"
          v-model="dialogValue"
          class="modal-input"
          type="text"
          data-testid="modal-input"
          :aria-invalid="dialogError ? 'true' : undefined"
          @input="dialogError = ''"
        />
      </div>
      <p v-if="dialogError" class="modal-err" role="alert">{{ dialogError }}</p>
    </ModalDialog>

    <ModalDialog
      v-else-if="dialog?.kind === 'deleteConv'"
      :title="t('chat.deleteTitle')"
      :text="t('chat.deleteConfirm')"
      :confirm-label="t('projects.delete')"
      danger
      @confirm="onDialogConfirm"
      @cancel="dialog = null"
    >
      <label class="modal-check" data-testid="delete-no-ask">
        <input type="checkbox" v-model="noAsk" />
        {{ t('chat.deleteNoAsk') }}
      </label>
    </ModalDialog>

    <!-- Leave a confidential conversation with messages (v1): the
         middle action is the destructive one (red), the confirm is the save. -->
    <ModalDialog
      v-if="leaveAsk"
      :title="t('chat.leaveTitle')"
      :confirm-label="tf('chat.leaveSave', { project: activeProjectName })"
      :cancel-label="t('chat.leaveStay')"
      :middle-label="t('chat.leaveDiscard')"
      middle-danger
      plain
      stacked
      data-testid="leave-conf-dialog"
      @confirm="leaveChoice('save')"
      @middle="leaveChoice('drop')"
      @cancel="leaveChoice('stay')"
    >
      <!-- Two paragraphs, as the mockup: the warning, then saveNote(). -->
      <p class="modal-text">{{ t('chat.leaveText') }}</p>
      <p class="modal-text">{{ saveNote() }}</p>
    </ModalDialog>

    <!-- Explicit save (title menu / "…"): one confirm, no question marks. -->
    <ModalDialog
      v-if="saveAsk"
      :title="t('chat.saveAskTitle')"
      :text="tf('chat.saveAskText', { note: saveNote() })"
      :confirm-label="tf('chat.leaveSave', { project: activeProjectName })"
      data-testid="save-conf-dialog"
      @confirm="confirmSave"
      @cancel="saveAsk = false"
    />

    <!-- Project settings (project-settings.html): its own drawer,
         outside the sidebar so the mobile sidebar's transform does not
         move it. It asks for the deletion it confirms. -->
    <ProjectSettings
      v-if="settingsId"
      :id="settingsId"
      @close="settingsId = ''"
      @delete="deleteProject"
    />
  </div>
</template>
