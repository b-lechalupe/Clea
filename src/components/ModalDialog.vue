<!--
  Reusable modal dialog.

  House rule: no native browser dialogs (prompt/confirm/alert) — every
  dialog is built from this component so the design stays consistent.

  Usage (the parent owns open/close via v-if):
    <ModalDialog v-if="open" title="…" :text="…" confirm-label="…"
                 @confirm="onOk" @cancel="open = false">
      <input … />   ← optional slot content (fields, …)
    </ModalDialog>

  Behaviors:
  - Enter confirms, Escape cancels (captured on document while mounted,
    so it works no matter where focus is; Enter is ignored in textareas
    so multi-line fields can still break lines). Set enterConfirms=false
    when the dialog's Enter should do nothing (e.g. a search field).
  - Clicking the scrim cancels; clicking the panel does not.
  - The confirm button is focused on open; callers that want the focus
    on a slot field should move it themselves after nextTick
    (focusConfirm() re-asserts the default). On close, focus returns to
    the element that was focused when the dialog opened.
  - confirm-icon slot: a small icon before the confirm label.
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { openLayer, closeLayer } from '../lib/backStack'
import { t } from '../lib/i18n'
import Icon from './Icon.vue'

const props = defineProps<{
  title: string
  /** Optional body text below the title. */
  text?: string
  confirmLabel: string
  cancelLabel?: string
  /** Optional third button between cancel and confirm (three-way dialogs). */
  middleLabel?: string
  /** Renders the middle button in the danger (red) style. */
  middleDanger?: boolean
  /** Single-action sheets (e.g. the choice field on mobile): hides cancel. */
  hideCancel?: boolean
  /** No footer at all: a sheet the caller closes itself (a request in
   *  flight), which Escape / the scrim therefore cannot cancel either. */
  hideActions?: boolean
  /** Stacks the footer buttons full width in a column at every width
   *  (mockup .acts.col3); the confirm button comes on top. */
  stacked?: boolean
  /** Renders the confirm button in the danger (red) style. */
  danger?: boolean
  /** Renders the confirm button as a plain (secondary) button. */
  plain?: boolean
  /** Enter only confirms by default; false lets the slot own the key. */
  enterConfirms?: boolean
  /** Test ids of the cancel/confirm buttons (default modal-cancel/modal-confirm). */
  cancelTestid?: string
  confirmTestid?: string
  /** Full-screen sheet (mockup .sheet.full): title + close button only,
   *  no footer buttons. Escape / scrim still cancel. */
  full?: boolean
}>()

const emit = defineEmits<{
  (e: 'confirm'): void
  (e: 'cancel'): void
  (e: 'middle'): void
}>()

const confirmRef = ref<HTMLButtonElement | null>(null)
const titleRef = ref<HTMLHeadingElement | null>(null)
let lastFocus: HTMLElement | null = null
// Phone Back: one history entry while mounted; Back runs the dialog's
// normal cancel path (same as Escape / scrim / its cancel button).
let backToken = -1

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    emit('cancel')
    return
  }
  if (props.enterConfirms !== false && e.key === 'Enter' && (e.target as HTMLElement | null)?.tagName !== 'TEXTAREA') {
    e.preventDefault()
    emit('confirm')
  }
}

function focusConfirm() {
  confirmRef.value?.focus()
}

onMounted(() => {
  lastFocus = document.activeElement as HTMLElement | null
  document.addEventListener('keydown', onKey, true)
  if (props.full) titleRef.value?.focus()
  else focusConfirm()
  backToken = openLayer(() => emit('cancel'))
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKey, true)
  closeLayer(backToken) // unmount IS the dialog's close (parent v-if)
  // Focus returns where it was (detached triggers are skipped).
  if (lastFocus?.isConnected) lastFocus.focus()
})

defineExpose({ focusConfirm })
</script>

<template>
  <div class="modal-scrim" @click.self="emit('cancel')">
    <div class="modal" :class="{ full: props.full }" role="dialog" aria-modal="true" :aria-label="props.title" data-testid="modal">
      <div v-if="props.full" class="fh">
        <h3 ref="titleRef" class="modal-title" tabindex="-1">{{ props.title }}</h3>
        <button class="icon-btn" type="button" :aria-label="t('common.close')" @click="emit('cancel')">
          <Icon name="close" stroke-width="2" />
        </button>
      </div>
      <h3 v-else class="modal-title">{{ props.title }}</h3>
      <p v-if="props.text" class="modal-text">{{ props.text }}</p>
      <slot />
      <div v-if="!props.full && !props.hideActions" class="modal-actions" :class="{ stacked: props.stacked }">
        <button v-if="!props.hideCancel" class="btn-ghost" type="button" :data-testid="props.cancelTestid ?? 'modal-cancel'" @click="emit('cancel')">
          {{ props.cancelLabel ?? t('chat.cancel') }}
        </button>
        <button v-if="props.middleLabel" class="btn-ghost" :class="{ 'danger-filled': props.middleDanger }" type="button" data-testid="modal-middle" @click="emit('middle')">
          {{ props.middleLabel }}
        </button>
        <button
          ref="confirmRef"
          :class="[props.plain ? 'btn-ghost' : 'btn-save', { danger: props.danger }]"
          type="button"
          :data-testid="props.confirmTestid ?? 'modal-confirm'"
          @click="emit('confirm')"
        >
          <slot name="confirm-icon" />
          {{ props.confirmLabel }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* The dialog's main button is the house --cta (bars .btn.cta):
   it keeps a 1px border in its own color. .btn-save keeps its own look
   where it is used outside dialogs. */
.modal-actions .btn-save:not(.danger) { background: var(--cta); border: 1px solid var(--cta); }
.modal-actions .btn-save:not(.danger):hover { background: var(--cta-h); border-color: var(--cta-h); }
</style>
