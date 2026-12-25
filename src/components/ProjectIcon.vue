<!--
  Project namespace icon (mockup .wi-ico): the quill micro in an
  identity circle for "root", a gray folder in a gray circle otherwise.
  The size comes from the parent rules in style.css: 22px in the sidebar
  lists, 16px in the topbar, 28px in the "all projects" rows.
-->
<script setup lang="ts">
import { theme } from '../lib/theme'
import { brandUrl } from '../lib/brand'
import Icon from './Icon.vue'
defineProps<{ id: string }>()
</script>

<template>
  <span class="wi-ico" :class="{ home: id === 'root' }" aria-hidden="true">
    <img
      v-if="id === 'root'"
      class="wi-quill"
      :src="brandUrl('quill-indicator', theme === 'day')"
      alt=""
    />
    <Icon v-else name="folder" />
  </span>
</template>
