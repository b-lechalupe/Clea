<!--
  Root component. Boot sequence:
    1. Feature-detect the browser (lib/features.ts) — if anything is
       missing, show the error screen and stop.
    2. Load persisted settings (Pinia store backed by IndexedDB).
    3. First run => settings gate (onboarding).
       Otherwise => the chat, which also starts the RAG engine in
       the background; the settings panel (settings) opens over
       the chat, which stays drawn behind it.
-->
<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { missingFeatures } from './lib/features'
import { useSettingsStore } from './stores/settings'
import { useChatStore } from './stores/chat'
import { applySyncConfig } from './lib/sync/orchestrator'
import { startRag } from './lib/rag/rag'
import UnsupportedBrowser from './components/UnsupportedBrowser.vue'
import SettingsGate from './components/SettingsGate.vue'
import SettingsPanel from './components/SettingsPanel.vue'
import ChatLayout from './components/ChatLayout.vue'
import ToastHost from './components/ToastHost.vue'

const settingsStore = useSettingsStore()
const chatStore = useChatStore()

/** Non-empty list of missing browser features => show the error screen. */
const missing = ref<string[]>([])
/** true while the settings panel is open over the chat. */
const showSettings = ref(false)

onMounted(async () => {
  missing.value = missingFeatures()
  if (missing.value.length > 0) return // stop: unsupported browser
  await settingsStore.init()
  // Resident sync service: presence + auto-sync while the app
  // is open, on the device's Settings.sync servers. Off (the
  // default) starts nothing. Quiet when there is nothing to sync.
  applySyncConfig(settingsStore.settings.sync)
  if (settingsStore.settings.onboardingDone) {
    await chatStore.init()
    // Load the RAG index and flush the embedding backlog, in the
    // background — never blocks the chat.
    void startRag()
  }
  // First run: the gate is the whole screen (the chat is not mounted).
})

/** Settings closed: back to the chat (initialize it on the first pass,
 *  and let the root project default follow any model change). */
async function closeSettings() {
  showSettings.value = false
  if (!chatStore.loaded) await chatStore.init()
  await chatStore.syncRootModel()
  // First-run gate: RAG never booted yet (boot path skips it while
  // onboarding is pending), so wiki_search would return [] until reload.
  // Idempotent when the worker already runs (settings reopened later —
  // reconfigureRag in the gate already re-sent the endpoint).
  void startRag()
}
</script>

<template>
  <UnsupportedBrowser v-if="missing.length > 0" :missing="missing" />
  <!-- Brief boot state while settings load from IndexedDB. -->
  <div v-else-if="!settingsStore.loaded" class="center-screen muted">…</div>
  <!-- First run: the onboarding gate alone. -->
  <SettingsGate v-else-if="!settingsStore.settings.onboardingDone" @done="closeSettings" />
  <!-- After onboarding the chat is always drawn: the settings panel opens
       over it (a drawer on a desktop, the whole screen on a phone), and
       `inert` keeps the chat behind from reacting to keys or pointers. -->
  <template v-else>
    <ChatLayout :inert="showSettings" @open-settings="showSettings = true" />
    <SettingsPanel v-if="showSettings" @close="closeSettings" />
  </template>
  <!-- One shared toast stack for the whole app. -->
  <ToastHost />
</template>
