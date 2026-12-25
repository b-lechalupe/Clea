<!--
  Segments: a choice of 2 or 3 modes with a sliding thumb (v1 redesign,
  e2e/mockups — mockup .seg). Radiogroup semantics with a roving
  tabindex: the selected thumb is the only tab stop; arrows (and
  Home/End) move the selection, which is the keyboard contract for
  radiogroups, so focus follows the thumb.
-->
<script setup lang="ts">
import { ref } from 'vue'

const props = defineProps<{
  /** The modes, in display order. */
  options: { value: string; label: string }[]
  /** The selected value. */
  modelValue: string
  /** aria-label of the group (the mode's title, e.g. "Mode"). */
  label: string
  disabled?: boolean
}>()

const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>()

const idx = () => Math.max(0, props.options.findIndex((o) => o.value === props.modelValue))

function select(i: number) {
  if (props.disabled) return
  const v = props.options[i]?.value
  if (v !== undefined && v !== props.modelValue) emit('update:modelValue', v)
}

/** Arrows wrap; Home/End jump. Selection and focus move together. */
function onKey(e: KeyboardEvent, i: number) {
  const n = props.options.length
  const to: Partial<Record<string, number>> = {
    ArrowRight: i + 1, ArrowDown: i + 1,
    ArrowLeft: i - 1, ArrowUp: i - 1,
    Home: 0, End: n - 1,
  }
  const t = to[e.key]
  if (t === undefined || n === 0) return
  e.preventDefault()
  const j = ((t % n) + n) % n
  select(j)
  // select() may not re-render the thumb before we focus (same value).
  requestAnimationFrame(() => buttons.value[j]?.focus())
}

const buttons = ref<(HTMLElement | undefined)[]>([])
</script>

<template>
  <div
    class="seg"
    role="radiogroup"
    :aria-label="label"
    :style="{ '--n': options.length, '--i': idx() }"
  >
    <button
      v-for="(o, i) in options"
      :key="o.value"
      :ref="(el) => (el ? (buttons[i] = el as HTMLElement) : (buttons[i] = undefined))"
      type="button"
      role="radio"
      class="seg-btn"
      :aria-checked="o.value === modelValue"
      :tabindex="o.value === modelValue ? 0 : -1"
      :disabled="disabled"
      @click="select(i)"
      @keydown="onKey($event, i)"
    >
      {{ o.label }}
    </button>
  </div>
</template>

<style scoped>
/* Mockup .seg: the thumb is a ::before translated by --i; one transition
   explains the state change, and the global reduced-motion rule kills it. */
.seg {
  position: relative;
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  padding: 3px;
  border: 0;
  gap: 0; /* the mockup's own value (a grid without gaps) */
  border-radius: 11px;
  background: var(--bg-bubble);
}
html[data-theme='night'] .seg { background: var(--bg-side); }
.seg::before {
  content: '';
  position: absolute;
  inset-block: 3px;
  left: 3px;
  width: calc((100% - 6px) / var(--n));
  border-radius: 8px;
  background: var(--bg-raised);
  box-shadow: 0 1px 3px rgba(38, 36, 30, .16);
  transform: translateX(calc(var(--i) * 100%));
  transition: transform .24s cubic-bezier(.3, .8, .3, 1);
  pointer-events: none;
}
html[data-theme='night'] .seg::before { background: var(--line-2); }
.seg-btn {
  position: relative;
  min-height: 40px;
  padding: 0 4px;
  border: 0;
  border-radius: 8px;
  background: none;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink-2);
  white-space: nowrap;
  cursor: pointer;
}
.seg-btn:hover:not(:disabled) { color: var(--ink); }
.seg-btn[aria-checked='true'] { color: var(--ink); }
.seg-btn:focus-visible { outline-offset: -2px; }
@media (max-width: 720px) {
  .seg-btn { min-height: 46px; }
}
@media (max-width: 350px) {
  .seg-btn { font-size: 12.5px; padding: 0 1px; }
}
</style>
