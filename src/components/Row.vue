<!--
  Row: one line inside a Group (v1 redesign, e2e/mockups).
  Rows are split by a hairline; the row owns its shell, the caller owns
  the content through slots:
    icon  — leading 20px svg
    (default) — .tx text block: <b>title</b> and/or <small>help</small>
    end   — trailing value or control (nowrap)

  Variants:
    stack    — column layout for fields (label + control, no inner scroll)
    asButton — the whole row is a <button> (clickable row, mockup .act
               accent with :act)
    :for     — the row is a <label for> (switch rows: tapping the row
               toggles the checkbox)
-->
<script setup lang="ts">
withDefaults(
  defineProps<{
    stack?: boolean
    asButton?: boolean
    /** Accent (mockup button.row.act): the row leads somewhere. */
    act?: boolean
    /** Render a <label :for> (switch rows). */
    forId?: string
  }>(),
  { stack: false, asButton: false, act: false, forId: undefined },
)
</script>

<template>
  <component
    :is="asButton ? 'button' : forId ? 'label' : 'div'"
    :type="asButton ? 'button' : undefined"
    :for="forId || undefined"
    class="row"
    :class="{ stack, act: asButton && act }"
  >
    <slot name="icon" />
    <div v-if="$slots.default" class="tx"><slot /></div>
    <div v-if="$slots.end" class="end"><slot name="end" /></div>
  </component>
</template>

<style scoped>
.row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 54px;
  min-width: 0;
  padding: 10px var(--row-x);
  position: relative;
  width: 100%;
}
.row + .row { border-top: 1px solid var(--line); }
.row .tx { flex: 1; min-width: 0; }
.row .tx :deep(b),
.row .tx :deep(label) { display: block; font-size: 14.5px; font-weight: 600; line-height: 1.4; }
.row .tx :deep(small) { display: block; font-size: 13px; line-height: 1.45; color: var(--ink-2); overflow-wrap: anywhere; }
.row > :deep(svg) { width: 20px; height: 20px; flex-shrink: 0; color: var(--ink-2); }
.row .end { font-size: 13px; color: var(--ink-2); white-space: nowrap; }
/* A grid, so a control in the slot keeps the box the mockup gives the
   element that sits directly in the row: it fills the slot and keeps its
   automatic minimum height (a block child would compute min-height: 0). */
.row .end { display: grid; }
/* The row shell overrides the global button styles. */
button.row {
  border: 0;
  border-radius: 0;
  background: none;
  text-align: left;
  font: inherit;
  color: inherit;
  cursor: pointer;
}
button.row:hover:not(:disabled) { background: var(--hover); }
button.row:focus-visible { outline-offset: -3px; }
/* Both are slot content, so they need :deep (a plain `b` would only match
   this component's own markup). */
button.row.act :deep(b),
button.row.act :deep(svg) { color: var(--accent-2); }
.row.stack { flex-direction: column; align-items: stretch; gap: 6px; padding-block: 12px; }
/* A stacked field's label is a field label, not a row title (mockup
   .row.stack label). */
.row.stack :deep(label) { font-size: 13.5px; }
/* A row that carries a switch is a tap target for it. */
.row:has(:deep(.switch)) { cursor: pointer; }
@media (max-width: 720px) {
  .row { min-height: 60px; }
}
</style>
