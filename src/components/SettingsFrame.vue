<!--
  The frame the two settings screens share: the
  scrim, the panel shell, Escape and the phone's Back button, the "unsaved
  changes" question, the "All saved" foot, and the focus given back to the
  opener. Each panel fills it with what is its own: the general settings
  put their nav and their sections in the default slot, the project
  settings their one page.

  No `head` slot: the general panel has two heads (the nav's and the
  section's), the project one a single one. So the panels keep their heads
  and their `.gs-main` / `.gs-pane`, and the CSS of that shared layout sits
  once in style.css — a panel's scoped style cannot reach the shell below,
  which is this file's markup.

  The slot hands out `askClose` for the panels' X buttons: with changes it
  asks first. The question's Save runs the panel's save, which closes only
  when it went through (a name to fill, an address that serves nothing).
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { t } from '../lib/i18n'
import { openLayer, closeLayer } from '../lib/backStack'
import ModalDialog from './ModalDialog.vue'

const props = defineProps<{
  /** Unsaved changes: the foot and the closing question follow it. */
  dirty: boolean
  /** The panel's aria-label. */
  label: string
  /** The test ids the panels keep their own of (a settings test names them);
   *  the scrim and the foot's first two buttons are the same in both. */
  ids: { panel: string; foot: string; save: string }
  /** One page instead of a drawer with a nav column (`.gs.one`: 580 px, a
   *  dialog since nothing is drawn beside it, and the project's own wording
   *  for the question). */
  one?: boolean
  /** Another class on the shell: `sec-open` while the general drawer's
   *  section slides over the list. */
  panelClass?: string
  /** A dialog of the panel is open: it takes the Escape before the frame. */
  dialogsOpen?: boolean
  /** Given when the panel takes the Escape itself: it is handed `askClose`,
   *  and the general drawer walks back to its list instead of asking. */
  escape?: (ask: () => void) => void
}>()

const emit = defineEmits<{
  /** The foot's Save, and the question's: the panel closes on success. */
  (e: 'save'): void
  /** The foot's Cancel: the draft is dropped, with a word about it. */
  (e: 'cancel'): void
  /** Leaving without saving: Back to chat, or the question's Discard. */
  (e: 'close'): void
}>()

const askOpen = ref(false)

/** X / Escape / scrim / phone Back with changes: ask before dropping them. */
function askClose(): void {
  if (props.dirty) askOpen.value = true
  else emit('close')
}

/** Capture on the window, so it runs BEFORE an open dialog's own handler
 *  (document, capture too): otherwise that handler has already closed the
 *  dialog by the time we look, and dismissing a dialog would pop the
 *  panel's question. The key stops here once we act, so the question we
 *  open does not catch the same Escape. */
function onKey(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || props.dialogsOpen || askOpen.value) return
  // An open choice field takes this Escape first: it closes the list, the
  // panel stays (its own handler is on the panel, so ours runs first).
  if (document.querySelector('.cf.open')) return
  e.stopPropagation()
  if (props.escape) props.escape(askClose)
  else askClose()
}

let backToken = -1
const opener = document.activeElement as HTMLElement | null
onMounted(() => {
  backToken = openLayer(() => askClose())
  window.addEventListener('keydown', onKey, true)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true)
  closeLayer(backToken)
  if (opener?.isConnected) opener.focus()
})
</script>

<template>
  <div class="gs-scrim" data-testid="settings-scrim" @click="askClose" />
  <aside
    class="gs"
    :class="props.one ? 'one' : props.panelClass"
    :data-testid="props.ids.panel"
    :role="props.one ? 'dialog' : undefined"
    :aria-modal="props.one ? 'true' : undefined"
    :aria-label="props.label"
  >
    <slot :ask-close="askClose" />

    <div class="gs-foot" :data-testid="props.ids.foot">
      <p data-testid="settings-foot-text">{{ props.dirty ? t('settings.foot.dirty') : t('settings.foot.saved') }}</p>
      <button v-if="!props.dirty" class="btn" type="button" data-testid="settings-leave" @click="emit('close')">
        {{ t('settings.foot.leave') }}
      </button>
      <template v-else>
        <button class="btn" type="button" data-testid="settings-cancel" @click="emit('cancel')">{{ t('settings.foot.cancel') }}</button>
        <button class="btn cta" type="button" :data-testid="props.ids.save" @click="emit('save')">{{ t('settings.saveChanges') }}</button>
      </template>
    </div>
  </aside>

  <!-- Closing with changes asks first (no native dialogs). -->
  <ModalDialog
    v-if="askOpen"
    :title="t('settings.ask.title')"
    :text="props.one ? t('projects.askText') : t('settings.ask.text')"
    :cancel-label="t('settings.ask.keep')"
    :middle-label="t('settings.ask.discard')"
    :confirm-label="t('settings.saveChanges')"
    @cancel="askOpen = false"
    @middle="emit('close')"
    @confirm="askOpen = false; emit('save')"
  />
</template>

<style scoped>
/* The shell (settings .gs): a sheet on the right, two rows — the
   content and the foot. What it holds belongs to the panels; the shared
   rules of that content (.gs-main, .gs-head, .gs-pane) are in style.css. */
.gs {
  position: fixed;
  inset: 0 0 0 auto;
  z-index: 56;
  width: min(860px, 100%);
  display: grid;
  grid-template: minmax(0, 1fr) auto / 248px minmax(0, 1fr);
  overflow: hidden;
  background: var(--bg);
  box-shadow: var(--drawer-sh);
  animation: slideIn .3s cubic-bezier(.3, .8, .3, 1);
}
/* One page (the project settings): narrower, and no nav column. */
.gs.one { width: min(580px, 100%); grid-template-columns: minmax(0, 1fr); }

/* The foot is the house .gs-foot (style.css, the wiki editor's too), placed
   under the content. In the drawer it takes the right column — the nav
   spans both rows of the left one; a one page and every phone have a single
   column, where it lands there by itself. */
@media (min-width: 721px) { .gs:not(.one) .gs-foot { grid-area: 2 / 2; } }

@media (max-width: 720px) {
  .gs:not(.one) { width: 100%; grid-template-columns: minmax(0, 1fr); }
  .gs-foot { padding: 10px 16px calc(10px + env(safe-area-inset-bottom)); }
  .gs-foot p { display: none; }
  .gs-foot .btn { flex: 1; }
}
</style>
