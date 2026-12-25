<!--
  WebSearchCard: the "Web search" card of settings.
  Two modes (Off / Self-hosted), the flow line "what leaves → to
  whom", and the disclosure the first time a mode is enabled — in the
  card on a desktop, a bottom sheet on a phone. A stored "provider"
  choice (for the Tauri version) loads as off, untouched in the
  store.

  the card edits the panel's working copy (v-model) and never
  writes the settings itself — Save writes it, Cancel drops it. The one
  exception is the disclosure consent (`accepted`), which is not a setting: the card
  stores it at once so a Cancel does not ask for it again.
-->
<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { t } from '../lib/i18n'
import { hostOf } from '../lib/url'
import type { WebSearchPrefs } from '../lib/web/search'
import { useSettingsStore } from '../stores/settings'
import { useMediaQuery } from '../lib/useMediaQuery'
import Segments from './Segments.vue'
import FlowLine from './FlowLine.vue'
import ModalDialog from './ModalDialog.vue'
import DisclosureFacts from './DisclosureFacts.vue'
import Icon from './Icon.vue'

const props = defineProps<{ modelValue: WebSearchPrefs }>()
const emit = defineEmits<{ (e: 'update:modelValue', value: WebSearchPrefs): void }>()
const store = useSettingsStore()
/** the panel's working copy (), never the store. */
const w = computed(() => props.modelValue)
const isMobile = useMediaQuery('(max-width: 720px)')

const modes = computed(() => [
  { value: 'off', label: t('web.mode.off') },
  { value: 'self', label: t('web.mode.self') },
])

// A stored "provider" choice (before the managed mode left the web
// runtime) loads as off — never rewritten, its key waits for Tauri.
const shown = computed(() => (w.value.mode === 'provider' ? 'off' : w.value.mode))

/** Edit the working copy; the panel writes it on Save. */
function set(patch: Partial<WebSearchPrefs>): void {
  emit('update:modelValue', { ...w.value, ...patch })
}

/** a mode the user has not yet accepted asks first; "Not now"
 *  keeps the old mode, "Turn on" accepts it and switches. "Off"
 *  and already-accepted modes switch at once. */
const pending = ref<{ mode: 'self'; review: boolean } | null>(null)

function chooseMode(v: string): void {
  if (v === shown.value) return
  pending.value = null
  if (v === 'off') return set({ mode: 'off' })
  const mode = v as 'self'
  if (w.value.accepted.includes(mode)) return set({ mode })
  pending.value = { mode, review: false }
}

/** The flow's "Details": the same facts again, to read (one "Close"). */
function openReview(): void {
  if (w.value.mode !== 'self') return
  pending.value = { mode: 'self', review: true }
}

function confirmPending(): void {
  if (!pending.value) return
  const { mode, review } = pending.value
  pending.value = null
  // The phone sheet's single button confirms: in review mode it only closes.
  if (review) return
  accept(mode)
}

/** the consent is NOT part of Save (): it goes to the
 *  store at once — `accepted` only, never the mode, an address or a key —
 *  and to the working copy, so a Cancel does not ask for it again. */
function accept(mode: 'self'): void {
  const has = store.settings.webSearch.accepted.includes(mode)
  void store.update({
    webSearch: { ...store.settings.webSearch, accepted: has ? store.settings.webSearch.accepted : [...store.settings.webSearch.accepted, mode] },
  })
  set({ mode, accepted: w.value.accepted.includes(mode) ? w.value.accepted : [...w.value.accepted, mode] })
}

function cancelPending(): void {
  pending.value = null
}

// The disclosure title receives focus when it opens (mockup behavior).
const disc = ref<InstanceType<typeof DisclosureFacts> | null>(null)
watch(pending, (p) => {
  if (p && !isMobile.value) void nextTick(() => disc.value?.focusTitle())
})

/** "What leaves → to whom": warn while the mode is not filled in yet. */
const flow = computed(() => {
  if (w.value.mode === 'self')
    return { dot: (w.value.url ? 'own' : 'warn') as 'own' | 'warn', host: hostOf(w.value.url), warn: t('web.flow.needUrl') }
  return { dot: undefined as undefined, host: '', warn: '' }
})

</script>

<template>
  <div class="group" data-testid="web-search-card">
    <div class="feat">
      <div class="feat-h">
        <Icon name="search" aria-hidden="true" />
        <div>
          <b>{{ t('web.name') }}</b>
          <small>{{ t('web.desc') }}</small>
        </div>
      </div>
      <Segments
        :options="modes"
        :model-value="shown"
        :label="t('web.name')"
        @update:model-value="chooseMode"
      />
      <!-- The Details click is on the button: FlowLine's action slot is
           plain content (its `details` emit is never fired by it). -->
      <FlowLine class="ws-flow" :dot="flow.dot">
        <template v-if="shown === 'off'">{{ t('web.flow.off') }}</template>
        <template v-else-if="flow.dot === 'warn'">{{ flow.warn }}</template>
        <template v-else>{{ t('web.flow.queries') }} → <b>{{ flow.host }}</b></template>
        <template v-if="shown !== 'off'" #action>
          <button type="button" data-testid="web-details" :aria-label="t('web.detailsAria')" @click="openReview">
            {{ t('web.details') }}
          </button>
        </template>
      </FlowLine>
    </div>

    <!-- Disclosure, in the card (desktop): the fields wait behind it. -->
    <DisclosureFacts
      v-if="!isMobile && pending"
      ref="disc"
      :title="pending.review ? t('web.discReview') : t('web.discTitle')"
    >
      <template #out>{{ t('web.disc.out') }}</template>
      <template #to>{{ t('web.disc.toSelf') }}</template>
      <template #stays>{{ t('web.disc.stays') }}</template>
      <template #actions>
        <div class="acts">
          <button v-if="pending.review" class="btn" data-testid="web-disc-close" type="button" @click="cancelPending">
            {{ t('common.close') }}
          </button>
          <template v-else>
            <button class="btn" data-testid="web-disc-no" type="button" @click="cancelPending">
              {{ t('web.disc.no') }}
            </button>
            <button class="btn cta" data-testid="web-disc-ok" type="button" @click="confirmPending">
              {{ t('web.disc.ok') }}
            </button>
          </template>
        </div>
      </template>
    </DisclosureFacts>

    <!-- Self-hosted: the SearXNG address. -->
    <template v-if="!pending && w.mode === 'self'">
      <div class="row stack">
        <label for="ws-url">{{ t('web.engineUrl') }}</label>
        <input
          id="ws-url"
          data-testid="web-engine-url"
          class="mono"
          type="text"
          inputmode="url"
          :value="w.url"
          placeholder="http://localhost:8080"
          autocapitalize="off"
          spellcheck="false"
          @input="set({ url: ($event.target as HTMLInputElement).value })"
        />
        <p class="hint">{{ t('web.engineUrlHint') }}</p>
      </div>
      <!-- The optional pre-shared key of a private instance (Bearer). -->
      <div class="row stack">
        <label for="ws-key">{{ t('web.selfKey') }}</label>
        <input
          id="ws-key"
          data-testid="web-self-key"
          class="mono"
          type="password"
          autocomplete="off"
          :value="w.selfKey"
          :placeholder="t('web.selfKeyPh')"
          autocapitalize="off"
          spellcheck="false"
          @input="set({ selfKey: ($event.target as HTMLInputElement).value })"
        />
      </div>
    </template>
  </div>

  <!-- Phone: the same disclosure is the house bottom sheet. -->
  <ModalDialog
    v-if="isMobile && pending"
    data-testid="web-search-disclosure"
    :title="pending.review ? t('web.discReview') : t('web.discTitle')"
    :hide-cancel="pending.review"
    :confirm-label="pending.review ? t('common.close') : t('web.disc.ok')"
    :cancel-label="t('web.disc.no')"
    @confirm="confirmPending"
    @cancel="cancelPending"
  >
    <DisclosureFacts>
      <template #out>{{ t('web.disc.out') }}</template>
      <template #to>{{ t('web.disc.toSelf') }}</template>
      <template #stays>{{ t('web.disc.stays') }}</template>
    </DisclosureFacts>
  </ModalDialog>
</template>

<style scoped>
/* Mockup settings, [data-card="search"] — the house tokens. */
.group {
  background: var(--bg-raised);
  border: 1px solid var(--line);
  border-radius: 14px;
  overflow: hidden;
}
.feat { padding: 16px var(--row-x) 14px; }
.feat-h { display: flex; gap: 12px; margin-bottom: 14px; }
.feat-h svg { width: 20px; height: 20px; flex-shrink: 0; margin-top: 2px; color: var(--accent-2); }
.feat-h b { display: block; font-size: 15.5px; font-weight: 600; line-height: 1.4; }
.feat-h small { display: block; font-size: 13.5px; line-height: 1.45; color: var(--ink-2); }
/* FlowLine is margin: 0; in the mockup the flow sits 10px under the
   segments. */
.feat .ws-flow { margin-top: 10px; }
/* The disclosure (mockup .disc + dl.facts + .acts) uses the global
   .disc / .acts / .btn in style.css. */
/* The mode's fields (mockup .pane-opt > .row.stack). */
.row.stack {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  position: relative;
  min-width: 0;
  min-height: 54px;
  padding: 12px var(--row-x);
  border-top: 1px solid var(--line);
}
.row.stack label { font-size: 13.5px; font-weight: 600; }
.row.stack .hint { margin: 0; font-size: 13px; line-height: 1.5; color: var(--ink-2); }
/* Key / address fields (mockup .gs input.mono). */
.mono {
  font-family: var(--font-mono);
  font-size: 13px;
  min-height: 42px;
  background: var(--bg);
  overflow-wrap: anywhere;
}
@media (max-width: 720px) {
  .row.stack { min-height: 60px; }
  .mono { min-height: 48px; font-size: 16px; }
}
</style>
