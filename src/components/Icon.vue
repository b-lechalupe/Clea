<!--
  One icon, one registry (src/lib/icons.ts): the drawing is the same
  everywhere, the presentation stays where the icon is used. Any attribute
  left out of the tag lands on the <svg>, so a place that draws the same
  path with another weight keeps its own (stroke-width, linejoin,
  aria-hidden, a class…). The defaults are the house icon: 24×24, no fill,
  currentColor, 1.8 round stroke with round joins.
-->
<script setup lang="ts">
import { ICONS, type IconName } from '../lib/icons'

defineProps<{ name: IconName }>()
</script>

<template>
  <svg
    v-html="ICONS[name]"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
  />
</template>