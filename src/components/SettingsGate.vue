<!--
  The first-run settings gate (onboarding) — nothing else.
  Collected: endpoint URL + port, optional API key, optional separate
  embeddings endpoint, then a connection test (GET /models) and manual
  choice of the chat model (and embedding model when several exist).
  "Let's go" persists everything and marks onboarding as done.

  After the first run the settings live in SettingsPanel.vue (the
  settings shell); the form logic is shared through
  composables/useSettingsForm.
-->
<script setup lang="ts">
import { lang, t, tf } from '../lib/i18n'
import { isInsecureHttpFromHttps, modelName } from '../lib/llm'
import { useSettingsForm } from '../composables/useSettingsForm'

const insecureHttpWarn = (value: string): boolean =>
  typeof window !== 'undefined' && isInsecureHttpFromHttps(value, window.location.protocol)

const props = defineProps<{
  /** Called after the user saves; the app switches to the chat. */
  onDone: () => void
}>()

const {
  form, canSave, save: saveForm, switchLanguage,
  testStatus, testMessage, foundModels, chatModels, embeddingModels,
  embedStatus, embedMessage, runTest, autoTest,
} = useSettingsForm()

async function save() {
  await saveForm({ onboardingDone: true })
  props.onDone()
}
</script>

<template>
  <div class="center-screen">
    <div class="card" data-testid="settings-gate">
      <!-- Language toggle, top-right of the card -->
      <button
        class="lang-toggle"
        data-testid="lang-toggle"
        :aria-label="'switch language'"
        @click="switchLanguage"
      >
        {{ lang === 'en' ? 'FR' : 'EN' }}
      </button>

      <h1>{{ t('settings.title') }}</h1>
      <p class="muted">{{ t('settings.subtitle') }}</p>

      <div class="field">
        <label for="endpoint-url">{{ t('settings.endpointUrl') }}</label>
        <input
          id="endpoint-url"
          data-testid="endpoint-url"
          type="text"
          v-model="form.endpointUrl"
          :placeholder="'http://localhost:12434'"
          @blur="autoTest"
        />
        <div class="muted">{{ t('settings.endpointUrl.hint') }}</div>
        <div v-if="insecureHttpWarn(form.endpointUrl)" class="muted insecure-warn">{{ t('settings.model.insecureHttp') }}</div>
      </div>

      <div class="field">
        <label for="api-key">{{ t('settings.apiKey') }}</label>
        <input
          id="api-key"
          data-testid="api-key"
          type="password"
          v-model="form.apiKey"
          autocomplete="off"
          @blur="autoTest"
        />
      </div>

      <!-- Embeddings only matter once search exists. They are still
           reachable, just not on the first screen the user sees. -->
      <details class="adv" data-testid="advanced-details">
        <summary>{{ t('settings.advanced') }}</summary>
        <div class="field">
          <label for="embeddings-url">{{ t('settings.embeddingsUrl') }}</label>
          <input
            id="embeddings-url"
            data-testid="embeddings-url"
            type="text"
            v-model="form.embeddingsUrl"
          />
          <div class="muted">{{ t('settings.embeddingsUrl.hint') }}</div>
          <div v-if="insecureHttpWarn(form.embeddingsUrl)" class="muted insecure-warn">{{ t('settings.model.insecureHttp') }}</div>
        </div>
        <div class="field">
          <label for="embeddings-model">{{ t('settings.embeddingsModel') }}</label>
          <select
            v-if="embeddingModels.length > 0"
            id="embeddings-model"
            data-testid="embeddings-model-select"
            v-model="form.embeddingsModel"
          >
            <option value="">—</option>
            <option v-for="m in embeddingModels" :key="m.id" :value="m.id">{{ modelName(m) }}</option>
          </select>
          <input v-else id="embeddings-model" data-testid="embeddings-model-input" type="text" v-model="form.embeddingsModel" />
        </div>
      </details>

      <!-- Connection test + result line -->
      <div class="test-row">
        <button
          data-testid="test-connection"
          :disabled="testStatus === 'testing' || form.endpointUrl.trim() === ''"
          @click="runTest"
        >
          {{ testStatus === 'testing' ? t('settings.testing') : t('settings.test') }}
        </button>

        <span v-if="testStatus === 'ok'" class="ok-text" data-testid="test-result">
          {{
            foundModels.length > 0
              ? tf('settings.test.ok', { n: foundModels.length })
              : t('settings.test.noModels')
          }}
        </span>
        <span v-else-if="testStatus === 'error'" class="error-text" data-testid="test-result">
          {{ tf('settings.test.fail', { error: testMessage }) }}
        </span>

        <!-- Embeddings probe result — the lexical-only degradation is
             surfaced here, not discovered later in the wiki. -->
        <span v-if="testStatus === 'ok' && embedStatus === 'testing'" class="muted" data-testid="embed-result">
          {{ t('settings.embed.testing') }}
        </span>
        <span v-else-if="testStatus === 'ok' && embedStatus === 'ok'" class="ok-text" data-testid="embed-result">
          {{ t('settings.embed.ok') }}
        </span>
        <span v-else-if="testStatus === 'ok' && embedStatus === 'fail'" class="error-text" data-testid="embed-result">
          {{ tf('settings.embed.fail', { error: embedMessage }) }}
        </span>
        <span v-else-if="testStatus === 'ok' && embedStatus === 'idle'" class="muted" data-testid="embed-result">
          {{ t('settings.embed.none') }}
        </span>
      </div>

      <div class="field">
        <label for="chat-model">{{ t('settings.chatModel') }}</label>
        <!-- Picker when the endpoint listed models, free text otherwise. -->
        <select v-if="chatModels.length > 0" id="chat-model" data-testid="chat-model-select" v-model="form.chatModel">
          <option v-for="m in chatModels" :key="m.id" :value="m.id">{{ modelName(m) }}</option>
        </select>
        <input v-else id="chat-model" data-testid="chat-model-input" type="text" v-model="form.chatModel" />
      </div>

      <p v-if="!canSave" class="muted">{{ t('settings.required') }}</p>

      <!-- UI: Save and Close are one pair, so they are one size. -->
      <div class="settings-actions">
        <button class="primary" data-testid="save-settings" :disabled="!canSave" @click="save">
          {{ t('settings.save') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Small layout niceties specific to this card. */
.lang-toggle {
  float: right;
  padding: 4px 10px;
  font-size: 12px;
  color: var(--text-soft);
}
.test-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}
/* "Test connection" is short enough to stay on one line even when the
   result text sits next to it. */
.test-row button { white-space: nowrap; }
.insecure-warn { color: var(--warn); }
</style>
