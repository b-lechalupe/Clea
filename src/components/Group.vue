<!--
  Group: one rounded surface holding rows (v1 redesign, e2e/mockups).
  One level of surface only: background > group > rows — never a card
  inside a card. Titles go OUTSIDE the group.
-->
<template>
  <div class="group"><slot /></div>
</template>

<style scoped>
.group {
  background: var(--bg-raised);
  border: 1px solid var(--line);
  border-radius: 14px;
  overflow: hidden;
}
.group + .group { margin-top: 16px; }
</style>
