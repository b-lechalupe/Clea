<!--
  Screen shown when the browser lacks a required API (see lib/features.ts).
  Shown *before* any other part of the app loads.
-->
<script setup lang="ts">
import { t } from '../lib/i18n'

defineProps<{
  /** Names of the missing browser features (shown as a list). */
  missing: string[]
}>()
</script>

<template>
  <div class="center-screen">
    <div class="card" data-testid="unsupported">
      <h1>{{ t('unsupported.title') }}</h1>
      <p>{{ t('unsupported.body') }}</p>
      <ul>
        <li v-for="name in missing" :key="name">{{ name }}</li>
      </ul>
      <p class="muted">{{ t('unsupported.hint') }}</p>
    </div>
  </div>
</template>
