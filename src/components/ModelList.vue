<!--
  ModelList: the list of models inside a menu.

  Each row shows the *friendly name* (the optional `name` field endpoints
  such as llama-swap or Ollama may expose) and, when different, the raw
  id underneath — so the user sees both the pretty label and exactly what
  will be sent to the API. The current model gets a check mark.

  When the endpoint exposes no model list at all, a free-text input stands
  in: the model id must remain manually settable).

  The settings' choice fields open the same list (one
  picker), so two optional props cover what they need: a first row that
  clears the choice, and the saved model pinned first when the server
  does not list it.
-->
<script setup lang="ts">
import { ref } from 'vue'
import { t } from '../lib/i18n'
import { isChatModel, modelName, type ModelInfo } from '../lib/llm'
import Icon from './Icon.vue'

const props = withDefaults(
  defineProps<{
    models: ModelInfo[]
    /** Currently selected model id ('' = none). */
    value: string
    /** A first row that clears the choice, labelled ("None, keywords only"). */
    noneLabel?: string
    /** false = the caller already picked the right kind (the settings pass
     *  the embeddings): keep every model, do not drop the non-chat ones. */
    chatOnly?: boolean
  }>(),
  { noneLabel: undefined, chatOnly: true },
)

const emit = defineEmits<{ (e: 'select', id: string): void }>()

// llama-swap lists image generators in the same /v1/models. They are
// hints, not guarantees — a model with no modality field stays in the list.
const list = (): ModelInfo[] => (props.chatOnly ? props.models.filter(isChatModel) : props.models)

// A 13-model endpoint is a wall of text; filter it once it is long.
const filter = ref('')
/** The rows: the saved model pinned first when the server does not list it
 *  (it stays visible and selectable), then the list. */
const shown = (): (ModelInfo & { absent?: boolean })[] => {
  const all = list()
  const q = filter.value.trim().toLowerCase()
  const pinned =
    props.value && !all.some((m) => m.id === props.value) && !q
      ? [{ id: props.value, absent: true }]
      : []
  const body =
    all.length <= 8 || !q
      ? all
      : all.filter((m) => (m.id + ' ' + String(m.name ?? '')).toLowerCase().includes(q))
  return [...pinned, ...body]
}

// llama-swap exposes `status.value` ("loaded" / "not loaded"). Picking a
// 31 B model that is not in memory looks like a hang, so say it.
const loaded = (m: ModelInfo) => {
  const v = String((m.status as { value?: unknown } | undefined)?.value ?? '').toLowerCase()
  return v === '' ? null : v === 'loaded' || v === 'ready'
}
</script>

<template>
  <div class="model-list">
    <!-- No usable row: free-text fallback. Same when the endpoint listed
         models none of which can answer (a list of image generators). -->
    <div v-if="list().length === 0" class="model-empty">
      <p>{{ t('chat.modelEmpty') }}</p>
      <input
        data-testid="model-id-input"
        type="text"
        :value="value"
        placeholder="gemma-3-27b-it-q5_K_M"
        @change="emit('select', ($event.target as HTMLInputElement).value.trim())"
      />
    </div>

    <!-- The mockup's .find field (the house rule from style.css). -->
    <div v-if="list().length > 8" class="find">
      <Icon name="search" stroke-width="2" aria-hidden="true" />
      <input
        data-testid="model-filter"
        type="search"
        v-model="filter"
        :placeholder="t('chat.modelFilter')"
      />
    </div>

    <!-- A field that can be cleared (the embeddings model). -->
    <button
      v-if="models.length > 0 && noneLabel"
      type="button"
      class="model-item"
      role="menuitemradio"
      :aria-checked="value === ''"
      data-testid="model-option-none"
      @click="emit('select', '')"
    >
      <span class="model-item-text"><span class="model-item-name">{{ noneLabel }}</span></span>
      <span v-if="value === ''" class="model-item-check" aria-hidden="true">✓</span>
    </button>

    <button
      v-for="m in models.length > 0 ? shown() : []"
      :key="m.id"
      type="button"
      class="model-item"
      role="menuitemradio"
      :aria-checked="m.id === value"
      :data-testid="`model-option-${m.id}`"
      @click="emit('select', m.id)"
    >
      <span class="model-item-text">
        <span class="model-item-name">{{ modelName(m) }}</span>
        <span v-if="modelName(m) !== m.id" class="model-item-id">{{ m.id }}</span>
        <small v-if="m.absent" class="model-item-absent">{{ t('choice.absent') }}</small>
      </span>
      <span v-if="loaded(m) !== null" class="model-item-loaded" data-testid="model-loaded">
        {{ loaded(m) ? '●' : '○' }}
      </span>
      <span v-if="m.id === value" class="model-item-check" aria-hidden="true">✓</span>
    </button>
  </div>
</template>

<style scoped>
.model-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 220px;
}

/* The panel (Menu.vue) is the scroll container: pin the search to its
   top so it stays usable while the rows scroll under it. The ground
   matches the panel (--bg-raised in both the desktop bubble and the
   mobile sheet) so rows do not show through while pinned; the top
   padding keeps the input off the panel edge once stuck. */
.model-list .find {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--bg-raised);
  padding-top: 6px;
}

.model-empty {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 6px 6px;
}
.model-empty p {
  margin: 0;
  font-size: 13px;
  color: var(--ink-3);
}
.model-empty input { width: 100%; }

/* Scoped styles win over the global `button` reset, so each row can be
   flat (no border) with a soft hover — the menu's own visual language. */
.model-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  text-align: left;
  padding: 9px 10px;
  background: transparent;
  border: none;
  border-radius: 8px;
  color: var(--ink);
  cursor: pointer;
}
.model-item:hover {
  background: var(--hover);
  color: var(--ink);
}
.model-item-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.model-item-name {
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.model-item-id {
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* The saved model the server does not list. */
.model-item-absent {
  font-size: 12px;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.model-item-check {
  color: var(--accent);
  flex-shrink: 0;
}
</style>
