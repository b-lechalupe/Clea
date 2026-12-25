<!--
  ChoiceField: the house replacement for every <select> (v1 redesign,
  e2e/mockups — mockup .pick/.pop). It owns what makes a FIELD:
  the label, the full-width `.pick` trigger, the free-text twin and the
  value. The list itself is the app's one menu (Menu.vue — desktop
  bubble, phone sheet, dismissal) and, for a model, the chat's own rows
  (ModelList.vue). One picker, not two.

  Model rules, carried by ModelList: the check mark is the
  user's choice, and a saved model missing from the server list stays
  visible, pinned first and marked absent. When the endpoint gives no
  /models list, the field degrades to a free-text input carrying the same
  value.
-->
<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { t } from '../lib/i18n'
import { modelName, type ModelInfo } from '../lib/llm'
import type { ChoiceOption } from '../lib/choice'
import Menu from './Menu.vue'
import ModelList from './ModelList.vue'
import Icon from './Icon.vue'

const props = withDefaults(
  defineProps<{
    /** The visible label; also the menu's accessible name. */
    label: string
    /** Plain rows (the language). Ignored when `models` is set. */
    options?: ChoiceOption[]
    /** The selected value. */
    modelValue: string
    /** false = the endpoint lists no models: free-text input. */
    hasList?: boolean
    placeholder?: string
    disabled?: boolean
    /** A model list: the panel is the chat's ModelList, same rows. */
    models?: ModelInfo[]
    /** ModelList: a first row that clears the choice ("None, keywords only"). */
    noneLabel?: string
  }>(),
  { options: () => [], hasList: true, placeholder: undefined, disabled: false, models: undefined, noneLabel: undefined },
)

const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>()

const uid = useId().replace(/[^a-zA-Z0-9-]/g, '')
const labelId = `cf-l-${uid}`
const inputId = `cf-i-${uid}`
const trigger = ref<HTMLButtonElement | null>(null)
const open = ref(false)

// --- free-text mode (no /models list) -------------------------------------
function onText(e: Event): void {
  emit('update:modelValue', (e.target as HTMLInputElement).value.trim())
}

// --- list mode ---------------------------------------------------------------
/** The label of the trigger: the picked row's name, else the raw value. */
const shownLabel = computed(() => {
  if (!props.modelValue && props.noneLabel) return props.noneLabel
  const rows = props.models
    ? props.models.map((m) => ({ value: m.id, label: modelName(m) }))
    : (props.options ?? [])
  return rows.find((o) => o.value === props.modelValue)?.label || props.modelValue || t('choice.select')
})

/** Arrows open straight into the list (mockup behavior). */
function onTriggerKey(e: KeyboardEvent): void {
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !open.value) {
    e.preventDefault()
    open.value = true
  }
}

function choose(v: string): void {
  open.value = false
  // The row is gone once the menu closes: the field takes the focus back.
  requestAnimationFrame(() => trigger.value?.focus())
  if (v !== props.modelValue) emit('update:modelValue', v)
}
</script>

<template>
  <div class="cf" :class="{ open }">
    <label class="cf-label" :id="labelId" :for="inputId">{{ label }}</label>
    <span class="cf-inl">
      <Menu v-if="hasList" v-model="open" align="right" :match-width="true" :label="label">
        <template #trigger>
          <button
            ref="trigger"
            type="button"
            class="pick"
            :id="inputId"
            :disabled="disabled"
            aria-haspopup="menu"
            :aria-expanded="open"
            :aria-labelledby="`${labelId} ${inputId}`"
            data-testid="choice-trigger"
            @keydown="onTriggerKey"
          >
            <span>{{ shownLabel }}</span>
            <Icon name="chevron-right-sm" stroke-width="2" aria-hidden="true" />
          </button>
        </template>

        <!-- A model: the chat's rows, the panel having already picked the
             right kind (chat models, or the embeddings). Anything else:
             the house menu row. -->
        <ModelList
          v-if="models"
          :models="models"
          :value="modelValue"
          :none-label="noneLabel"
          :chat-only="false"
          @select="choose"
        />
        <div v-else>
          <button
            v-for="o in options"
            :key="o.value"
            type="button"
            class="mi"
            role="menuitemradio"
            :aria-checked="o.value === modelValue"
            data-testid="choice-option"
            @click="choose(o.value)"
          >
            <span class="tx">{{ o.label }}<small v-if="o.sub">{{ o.sub }}</small></span>
            <Icon v-if="o.value === modelValue" name="check" class="ck-i" stroke-width="2.4" aria-hidden="true" />
          </button>
          <p v-if="!options.length" class="optl-empty">{{ t('choice.none') }}</p>
        </div>
      </Menu>
      <!-- No /models list: free text, same value. -->
      <input
        v-else
        :id="inputId"
        class="pick pickt"
        type="text"
        :value="modelValue"
        :placeholder="placeholder"
        :disabled="disabled"
        data-testid="choice-input"
        autocapitalize="off"
        spellcheck="false"
        autocomplete="off"
        @input="onText"
      />
      <!-- A control beside the field, as the mockup's .inl does (the model
           field's "refresh the list" button). -->
      <slot name="end" />
    </span>
  </div>
</template>

<style scoped>
.cf { display: grid; gap: 6px; min-width: 0; }
.cf-label { font-size: 13.5px; font-weight: 600; }
.cf-inl { display: flex; gap: 8px; align-items: center; min-width: 0; }
.cf-inl > :first-child { flex: 1; min-width: 0; }
/* Menu wraps the trigger: the field keeps the full width it had alone. */
.cf-inl > :first-child :deep(.menu-trigger) { display: flex; width: 100%; }
/* The field button (mockup .pick). */
.pick {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-width: 0;
  min-height: 42px;
  max-width: 100%;
  padding: 0 12px;
  border: 1px solid var(--line-2);
  border-radius: var(--radius);
  background: var(--bg);
  font-size: 14.5px;
  text-align: left;
  cursor: pointer;
}
.pick:hover:not(:disabled),
.pick[aria-expanded='true'] { border-color: var(--ink-3); color: var(--ink); }
.pick[aria-expanded='true'] { box-shadow: 0 0 0 3px var(--accent-soft); }
.pick span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pick svg { width: 14px; height: 14px; flex-shrink: 0; color: var(--ink-2); transform: rotate(90deg); }
/* Free-text twin: an input, not a button, but the same box. */
input.pickt {
  min-height: 42px;
  padding: 0 12px;
  border: 1px solid var(--line-2);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--ink);
  font-size: 14.5px;
}
input.pickt:focus { outline: none; border-color: var(--ink-3); box-shadow: 0 0 0 3px var(--accent-soft); }
.optl-empty { margin: 8px 10px; font-size: 14px; color: var(--ink-2); }
@media (max-width: 720px) {
  .pick, input.pickt { min-height: 48px; font-size: 16px; }
}
</style>
