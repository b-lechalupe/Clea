<!--
  FoldableLine: one foldable line in the thread (v1 redesign,
  e2e/mockups — mockup .lnb/.lnd). Reasoning, tool activity and
  error details all share it; the caller never shows raw JSON, it passes
  formatted content in the default slot.

  Closed by default; the detail DOM stays mounted (v-show) so an opened
  line keeps its scroll position and focus while streamed text arrives.
  The `pre` variant is the scrollable pre-wrap block for tool traces.
  `plain` is the mockup's item-less line: the same row as a <span>, no
  chevron, no detail. `live` swaps the icon for the mockup's three dots.
  `rowClass` wraps the row in <div :class="rowClass"> so the detail stays
  the row's next sibling inside .ln (the compaction line's .cmp, whose
  ::before/::after are the two rules); nothing changes when it is absent.
  with `controlled`, `modelValue` owns the open state (v-model),
  otherwise the component does. (`modelValue` alone cannot mean "the
  parent owns it": a Boolean prop absent from the tag is `false`, not
  `undefined`, so an uncontrolled line would never open.)
-->
<script setup lang="ts">
import { computed, ref } from 'vue'
import Icon from './Icon.vue'

const props = withDefaults(
  defineProps<{
    /** The visible line, e.g. "Reasoning", "Tools", the error title. */
    label: string
    /** Pre-wrap, scrollable detail (tool traces). */
    pre?: boolean
    /** Live indicator: the three dots in place of the icon slot. */
    live?: boolean
    /** Item-less line: a <span> row, no chevron, no detail. */
    plain?: boolean
    /** When set, the row sits in <div :class="rowClass"> (the .cmp line). */
    rowClass?: string
    testid?: string
    detailTestid?: string
    /** When set, `modelValue` owns the open state (v-model). */
    controlled?: boolean
    /** The open state, when `controlled`. */
    modelValue?: boolean
  }>(),
  { pre: false },
)
const emit = defineEmits<{ (e: 'update:modelValue', open: boolean): void }>()

const internal = ref(false)
const open = computed({
  get: () => (props.controlled ? props.modelValue : internal.value),
  set: (v) => {
    internal.value = v
    if (props.controlled) emit('update:modelValue', v)
  },
})
</script>

<template>
  <div class="ln">
    <!-- rowClass set: the row gets its wrapper; the detail stays the row's
         next sibling. Absent: the row sits directly in .ln, as before. -->
    <div v-if="rowClass" :class="rowClass">
      <span v-if="plain" class="lnb" :data-testid="testid">
        <span v-if="live" class="dots3" aria-hidden="true"><i></i><i></i><i></i></span>
        <slot v-else name="icon">
          <Icon name="fold" aria-hidden="true" />
        </slot>
        <span class="lt">{{ label }}</span>
      </span>
      <button v-else type="button" class="lnb" :data-testid="testid" :aria-expanded="open" @click="open = !open">
        <span v-if="live" class="dots3" aria-hidden="true"><i></i><i></i><i></i></span>
        <slot v-else name="icon">
          <Icon name="fold" aria-hidden="true" />
        </slot>
        <span class="lt">{{ label }}</span>
        <Icon name="chevron-right-sm" class="cv" stroke-width="2" aria-hidden="true" />
      </button>
    </div>
    <template v-else>
      <span v-if="plain" class="lnb" :data-testid="testid">
        <span v-if="live" class="dots3" aria-hidden="true"><i></i><i></i><i></i></span>
        <slot v-else name="icon">
          <Icon name="fold" aria-hidden="true" />
        </slot>
        <span class="lt">{{ label }}</span>
      </span>
      <button v-else type="button" class="lnb" :data-testid="testid" :aria-expanded="open" @click="open = !open">
        <span v-if="live" class="dots3" aria-hidden="true"><i></i><i></i><i></i></span>
        <slot v-else name="icon">
          <Icon name="fold" aria-hidden="true" />
        </slot>
        <span class="lt">{{ label }}</span>
        <Icon name="chevron-right-sm" class="cv" stroke-width="2" aria-hidden="true" />
      </button>
    </template>
    <div v-show="open" class="lnd" :class="{ tk: pre }" :data-testid="detailTestid">
      <slot />
    </div>
  </div>
</template>

<style scoped>
.ln { font-size: 13.5px; color: var(--ink-2); }
.lnb {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  max-width: 100%;
  min-height: 34px;
  padding: 2px 8px;
  margin-left: -8px;
  border: 0;
  border-radius: 8px;
  background: none;
  font-size: 13.5px;
  text-align: left;
  color: var(--ink-2);
  cursor: pointer;
}
.lnb:hover:not(:disabled) { background: var(--hover); color: var(--ink); }
/* :deep: a slot-provided icon is compiled in the CALLER's scope and would
   otherwise reach 0px without this rule. */
.lnb :deep(svg) { width: 16px; height: 16px; flex-shrink: 0; }
.lnb > .cv { width: 12px; height: 12px; transition: transform .18s; }
.lnb[aria-expanded='true'] > .cv { transform: rotate(90deg); }
.lnb:focus-visible { outline-offset: -2px; }
/* The .cmp line (mockup chat): the two 1px rules are the wrapper's
   ::before/::after. Scoped so `.cmp .lnb` beats `.lnb` above by specificity. */
.cmp { display: grid; grid-template-columns: 1fr auto 1fr; gap: 12px; align-items: center; }
.cmp::before, .cmp::after { content: ''; height: 1px; background: var(--line-2); }
.cmp .lnb { margin: 0; }
.cmp + .lnd { margin-top: -14px; max-width: 68ch; }
.lnd { margin: 4px 0 4px 7px; padding: 2px 0 2px 16px; border-left: 1px solid var(--line-2); line-height: 1.55; font-size: 13.5px; }
.lnd.tk { white-space: pre-wrap; max-height: 260px; overflow-y: auto; overscroll-behavior: contain; }
.dots3 { display: inline-flex; gap: 3px; width: 16px; justify-content: center; flex-shrink: 0; }
.dots3 i { width: 4px; height: 4px; border-radius: 50%; background: var(--accent); animation: d3 1.2s ease-in-out infinite; }
.dots3 i:nth-child(2) { animation-delay: .15s; }
.dots3 i:nth-child(3) { animation-delay: .3s; }
@keyframes d3 { 0%, 60%, 100% { opacity: .3; } 30% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .dots3 i { animation: none; } }
@media (max-width: 720px) {
  .lnb { min-height: 44px; font-size: 14.5px; }
  .ln { font-size: 14.5px; }
}
</style>
