<!--
  FlowLine: "what leaves → to whom", the same shape everywhere (v1
  redesign, e2e/mockups — mockup .flow). Color is never the only
  signal: the words carry the meaning, the dot only reinforces it.

    dot="own"   — a filled ok-green dot: your own server, or working
    dot="third" — a filled accent dot: sent to a third party
    dot="warn"  — a hollow warn dot: something is incomplete
    (no dot)    — nothing leaves the device

  The default slot holds the sentence; use <b> for the destination.
  The optional `action` slot (e.g. a "Details" link) fires `details`.
-->
<script setup lang="ts">
withDefaults(
  defineProps<{
    dot?: 'own' | 'third' | 'warn'
  }>(),
  { dot: undefined },
)
defineEmits<{ (e: 'details'): void }>()
</script>

<template>
  <p class="flow">
    <span v-if="dot" class="dot" :class="dot" aria-hidden="true" />
    <span class="fx"><slot /></span>
    <span v-if="$slots.action" class="act"><slot name="action" /></span>
  </p>
</template>

<style scoped>
.flow {
  display: flex;
  align-items: center;
  gap: 9px;
  margin: 0;
  min-height: 32px;
  font-size: 13.5px;
  line-height: 1.4;
  color: var(--ink-2);
}
.flow b { font-weight: 600; color: var(--ink); }
.fx { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
  border: 2px solid var(--ink-3);
  background: transparent;
}
.dot.own { border-color: var(--ok); background: var(--ok); }
.dot.third { border-color: var(--accent); background: var(--accent); }
.dot.warn { border-color: var(--warn); background: transparent; }
/* The "Details" link the caller puts in the action slot. */
.act :deep(button) {
  border: 0;
  background: none;
  padding: 6px 8px;
  margin: -6px -8px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--accent-2);
  white-space: nowrap;
  cursor: pointer;
  text-decoration: underline;
  text-decoration-color: transparent;
  text-underline-offset: 3px;
}
.act :deep(button:hover:not(:disabled)) { text-decoration-color: currentColor; }
@media (max-width: 720px) {
  .act :deep(button) { padding: 12px 8px; margin: -12px -8px; }
}
</style>
