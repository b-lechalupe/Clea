<!--
  Project settings (unit P1, e2e/mockups/project-settings.html).
  One page in the settings drawer style (.gs.one: 580 px on a desktop, the
  whole screen on a phone): the head carries the namespace icon, "Project
  settings" and the project's name (live while typing); then the name, the
  default model, the system prompt and the deletion.

  Clea (root) has no name field and no deletion, and its model IS the
  general chat model. Name, model and prompt wait for Save.
  The frame around it — the scrim, the shell, Escape and the phone's Back,
  the closing question, the footer — is SettingsFrame.vue, shared with the
  general settings. Connectors (MCP) are a later feature: no block here.
-->
<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import { t, tf, plural } from '../lib/i18n'
import { isChatModel } from '../lib/llm'
import { db } from '../lib/db'
import { toast } from '../lib/toast'
import { useChatStore } from '../stores/chat'
import { useProjectsStore } from '../stores/projects'
import { useSettingsStore } from '../stores/settings'
import ModalDialog from './ModalDialog.vue'
import SettingsFrame from './SettingsFrame.vue'
import Group from './Group.vue'
import Row from './Row.vue'
import ChoiceField from './ChoiceField.vue'
import ProjectIcon from './ProjectIcon.vue'
import Icon from './Icon.vue'

const props = defineProps<{ id: string }>()
/** 'close' = the user left (Back to chat, Cancel, Discard); 'delete' = the
 *  confirmation went through, the host removes the project. */
const emit = defineEmits<{ (e: 'close'): void; (e: 'delete', id: string): void }>()

const chat = useChatStore()
const projects = useProjectsStore()
const settings = useSettingsStore()

const isRoot = props.id === 'root'
/** The saved row this draft started from: the panel mounts once per open. */
const saved = projects.projects.find((p) => p.id === props.id)
const savedName = saved?.name ?? ''

/** What Save writes. `base` is the snapshot the dirty check compares to. */
const draft = reactive({ name: saved?.name ?? '', model: saved?.model ?? '', prompt: saved?.systemPrompt ?? '' })
const base = { ...draft }
const dirty = computed(
  () => (!isRoot && draft.name !== base.name) || draft.model !== base.model || draft.prompt !== base.prompt,
)
/** The head's name: what is being typed, the saved one while it is blank. */
const heading = computed(() => draft.name.trim() || savedName)

// --- the model ---------------------------------------------------------------
// Chat models only, as the general panel: the one rule (llm.ts isChatModel —
// no image generator, no embedder). No /models list: free text.
const modelOpts = computed(() => chat.models.filter(isChatModel))
const hasList = computed(() => chat.models.length > 0)
const modelHint = computed(
  () =>
    (hasList.value ? '' : t('settings.model.noListPrefix')) +
    (isRoot ? t('projects.modelHintRoot') : t('projects.modelHint')),
)
const promptNote = computed(
  () => (isRoot ? t('projects.promptNoteRoot') : t('projects.promptNote')) + ' ' + t('projects.promptNoteAsk'),
)

// --- Save / Cancel -----------------------------------------------------------
const nameInput = ref<HTMLInputElement | null>(null)
/** Under the name field (role=alert), empty = no message. */
const nameErr = ref('')

async function save(): Promise<void> {
  const name = draft.name.trim()
  // An empty name blocks Save with a message — it is never ignored.
  if (!isRoot && !name) {
    nameErr.value = t('projects.nameRequired')
    await nextTick()
    nameInput.value?.focus()
    return
  }
  if (!isRoot) await projects.renameProject(props.id, name)
  if (draft.model.trim()) await projects.setProjectModel(props.id, draft.model)
  await projects.setSystemPrompt(props.id, draft.prompt)
  // Clea's model is one value in two panels.
  if (isRoot) await settings.update({ chatModel: draft.model.trim() })
  toast(t('projects.saved'))
  emit('close')
}

function cancel(): void {
  // The draft dies with the panel: dropping it IS the cancel.
  toast(t('settings.discarded'))
  emit('close')
}

// --- the deletion ------------------------------------------------------------
const askDelete = ref(false)
const deleteText = ref('')

/** What goes with the project, counted from the database. */
async function openDelete(): Promise<void> {
  const [convs, wiki] = await Promise.all([
    db.conversations.where('projectId').equals(props.id).count(),
    db.wiki.where('namespace').equals(props.id).count(),
  ])
  const bits = [
    convs ? plural(convs, 'projects.counts.conv.one', 'projects.counts.conv.many') : '',
    wiki ? plural(wiki, 'projects.counts.wiki.one', 'projects.counts.wiki.many') : '',
  ].filter(Boolean)
  deleteText.value = `${bits.length ? tf('projects.deleteWhat', { list: bits.join(` ${t('projects.and')} `) }) : t('projects.deleteEmpty')} ${t('projects.deleteSynced')}`
  askDelete.value = true
}

function confirmDelete(): void {
  askDelete.value = false
  emit('delete', props.id)
}

// --- the head -----------------------------------------------------------------
const title = ref<HTMLElement | null>(null)
onMounted(() => title.value?.focus({ preventScroll: true }))
</script>

<template>
  <SettingsFrame
    one
    :dirty="dirty"
    :label="t('projects.settings')"
    :ids="{ panel: 'project-settings', foot: 'project-settings-foot', save: 'settings-save' }"
    :dialogs-open="askDelete"
    @save="save"
    @cancel="cancel"
    @close="emit('close')"
  >
    <template #default="{ askClose }">
      <div class="gs-main">
        <div class="gs-head">
          <ProjectIcon :id="props.id" />
          <div class="ttl">
            <small>{{ t('projects.settings') }}</small>
            <h2 ref="title" tabindex="-1">{{ heading }}</h2>
          </div>
          <button class="icon-btn" type="button" data-testid="settings-close" :aria-label="t('projects.closeAria')" @click="askClose">
            <Icon name="close" aria-hidden="true" />
          </button>
        </div>

        <div class="gs-pane">
          <div class="sec">
            <Group>
              <!-- Clea's name is fixed: it already sits in the head. -->
              <Row v-if="!isRoot" stack>
                <label for="settings-name">{{ t('projects.nameLabel') }}</label>
                <input
                  id="settings-name"
                  ref="nameInput"
                  v-model="draft.name"
                  type="text"
                  maxlength="80"
                  autocomplete="off"
                  data-testid="settings-name"
                  :aria-invalid="nameErr ? 'true' : undefined"
                  aria-describedby="settings-name-err"
                  @input="nameErr = ''"
                />
                <p id="settings-name-err" class="err" role="alert">{{ nameErr }}</p>
              </Row>
              <Row stack>
                <ChoiceField
                  data-testid="settings-model"
                  :label="isRoot ? t('projects.rootModel') : t('projects.model')"
                  :models="modelOpts"
                  :has-list="hasList"
                  v-model="draft.model"
                />
                <p class="hint">{{ modelHint }}</p>
              </Row>
            </Group>

            <h3 class="grp-t"><label for="settings-prompt">{{ t('projects.prompt') }}</label></h3>
            <textarea
              id="settings-prompt"
              v-model="draft.prompt"
              class="prompt"
              data-testid="modal-prompt"
              :placeholder="t('projects.promptExample')"
            />
            <p class="note">{{ promptNote }}</p>

            <!-- The root is the home scope: it cannot be deleted. -->
            <template v-if="!isRoot">
              <h3 class="grp-t">{{ t('projects.deletion') }}</h3>
              <Group>
                <Row as-button act class="danger" data-testid="settings-delete" @click="openDelete">
                  <template #icon>
                    <Icon name="bin" aria-hidden="true" />
                  </template>
                  <b>{{ t('projects.deleteRow') }}</b>
                </Row>
              </Group>
            </template>
          </div>
        </div>
      </div>
    </template>
  </SettingsFrame>

  <!-- Deleting states what goes with the project. -->
  <ModalDialog
    v-if="askDelete"
    :title="tf('projects.deleteTitle', { name: savedName })"
    :text="deleteText"
    :confirm-label="t('projects.deleteBtn')"
    danger
    @confirm="confirmDelete"
    @cancel="askDelete = false"
  />
</template>

<style scoped>
/* This page's own part of project-settings.html — the shell and the foot
   are SettingsFrame.vue (.gs.one), the layout the two settings screens
   share is in style.css. House tokens only. */
/* The settings drawer carries the namespace icon a step larger (mockup). */
.gs-head .wi-ico { width: 34px; height: 34px; }
.gs-head .wi-ico :deep(svg) { width: 15px; height: 15px; }
.ttl { flex: 1; min-width: 0; }
.ttl small { display: block; font-size: 12.5px; line-height: 1.3; color: var(--ink-2); }
.ttl h2 { font-size: 20px; font-weight: 600; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; outline: none; }
/* A stacked row is a field: the label, the control, then its hint or error
   (mockup .row.stack) — the Row component wraps the slot in .tx. */
:deep(.row.stack .tx) { display: flex; flex-direction: column; gap: 6px; }
:deep(.row.stack label) { font-size: 13.5px; font-weight: 600; }
.gs input[type='text'] { min-height: 42px; background: var(--bg); font-size: 14.5px; }
.gs input[type='text'][aria-invalid='true'] { border-color: var(--danger); }
/* The global .err carries a 12px bottom margin; inside the field's column
   the gap is the spacing, and an empty one takes no room at all. */
.err { margin: 0 !important; }
.err:empty { display: none; }
.hint { margin: 0; font-size: 13px; line-height: 1.5; color: var(--ink-2); }
/* The prompt grows with its text (field-sizing), never scrolls inside. */
.prompt {
  display: block;
  width: 100%;
  min-height: 168px;
  resize: none;
  overflow: hidden;
  padding: 12px 14px;
  border: 1px solid var(--line-2);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--ink);
  font-size: 14.5px;
  line-height: 1.6;
  field-sizing: content;
}
.prompt::placeholder { color: var(--ink-2); opacity: 0.85; }
/* The destructive row (mockup .row.act.danger): red text and icon. */
.danger :deep(b),
.danger :deep(svg) { color: var(--danger) !important; }

@media (max-width: 720px) {
  .gs input[type='text'] { min-height: 48px; font-size: 16px; }
  .prompt { min-height: 200px; font-size: 16px; }
  .icon-btn { width: 44px; height: 44px; }
}
</style>