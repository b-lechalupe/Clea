<!--
  DisclosureFacts: "What leaves / To whom / What stays here" — the
  disclosure facts, shown before anything leaves the device (v1 redesign,
  e2e/mockups — mockup .disc + dl.facts).

  Presentational on purpose: the caller decides WHERE it appears (inline
  under the group on desktop, inside a ModalDialog sheet on mobile) and
  the actions (Turn on / Not now). Say the consequence, not the
  mechanism; say it before, not after.
-->
<script setup lang="ts">
import { ref } from 'vue'
import { t } from '../lib/i18n'

withDefaults(
  defineProps<{
    title?: string
  }>(),
  { title: undefined },
)

const titleEl = ref<HTMLElement | null>(null)
function focusTitle(): void {
  titleEl.value?.focus({ preventScroll: true })
}
defineExpose({ focusTitle })
</script>

<template>
  <div class="disc">
    <h3 v-if="title" ref="titleEl" tabindex="-1">{{ title }}</h3>
    <dl class="facts">
      <div>
        <dt>{{ t('facts.out') }}</dt>
        <dd><slot name="out" /></dd>
      </div>
      <div>
        <dt>{{ t('facts.to') }}</dt>
        <dd><slot name="to" /></dd>
      </div>
      <div>
        <dt>{{ t('facts.stays') }}</dt>
        <dd><slot name="stays" /></dd>
      </div>
    </dl>
    <slot name="actions" />
  </div>
</template>

<style scoped>
/* .disc itself (padding, top rule, background) is the global one in
   style.css — this component only shapes its heading and facts. */
.disc h3 {
  margin: 0 0 12px;
  font: 500 var(--clea-size-title-2) / 1.3 var(--clea-font-brand);
  font-variation-settings: 'SOFT' 0, 'WONK' 0;
  text-wrap: balance;
}
.disc h3:focus { outline: none; }
.facts { margin: 0; display: grid; gap: 12px; }
.facts dt { font-size: 13px; font-weight: 600; }
.facts dd { margin: 1px 0 0; font-size: 14px; line-height: 1.5; color: var(--ink-2); }
</style>
