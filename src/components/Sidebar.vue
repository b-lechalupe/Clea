<!--
  Sidebar (v1 bars, e2e/mockups/bars.html):
   - brand row with the collapse button
   - "new conversation" main button + the confidential one (domino mask)
   - scrollable area: the project rows (Clea + three; the active project
     takes the last place if it is not among them — no reordering on click)
     and the conversation history under its own search field
   - footer with the global settings entry point

  Every row is a wide `.go` button plus an optional `.sub` action as a
  SIBLING (the old nested role=button inside the row's <button> was invalid
  HTML and broke keyboard/touch).

  Navigation guard: leaving a confidential conversation that has messages
  asks first (save / leave without saving / stay) — the ask lives in
  ChatLayout, and every exit path of this sidebar goes through `go()`.

  On narrow screens it becomes a sliding overlay (see style.css media
  query) toggled by the topbar panel button.
-->
<script setup lang="ts">
import { computed, ref } from 'vue'
import { t, tf } from '../lib/i18n'
import { useChatStore } from '../stores/chat'
import { useProjectsStore } from '../stores/projects'
import { useMediaQuery } from '../lib/useMediaQuery'
import { theme } from '../lib/theme'
import { brandUrl } from '../lib/brand'
import Menu from './Menu.vue'
import ProjectIcon from './ProjectIcon.vue'
import type { ConversationRow, ProjectRow } from '../lib/db'
import Icon from './Icon.vue'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toggle'): void
  (e: 'open-settings'): void
  (e: 'new-conv'): void
  (e: 'new-conf'): void
  (e: 'open-conv', id: string): void
  (e: 'switch-project', id: string): void
  (e: 'project-settings', id: string): void
  (e: 'all-projects'): void
  (e: 'new-project'): void
  (e: 'rename-conv', conv: ConversationRow): void
  (e: 'delete-conv', id: string): void
  (e: 'save-conv'): void
}>()

const store = useChatStore()
const projects = useProjectsStore()
const isMobile = useMediaQuery('(max-width: 720px)')

// --- projects (v1) ----------------------------------------------------
// Clea + three; the active project takes the last place if it is not among
// them. No reordering on click (v1 rule).
const shownProjects = computed<ProjectRow[]>(() => {
  const all = projects.projects
  const s = all.slice(0, 4)
  if (!s.some((p) => p.id === projects.activeId)) s[s.length - 1] = projects.active!
  return s
})
const allLabel = computed(() =>
  projects.projects.length > 4
    ? tf('sidebar.allProjects', { n: projects.projects.length })
    : t('sidebar.newProject'),
)

// --- conversation menu ("…") ---------------------------------------------------
// One menu at a time, anchored to its row's sub button (Menu popover on
// desktop, left sheet on mobile). Its actions are emitted to ChatLayout,
// which owns the dialogs and the confidential save.
const convMenuId = ref<string | null>(null)

// --- search -------------------------------------------------------------------
const query = ref('')

function matches(conv: ConversationRow): boolean {
  const q = query.value.trim().toLowerCase()
  if (!q) return true
  return (conv.title || '').toLowerCase().includes(q)
}

// --- the listed conversations ---------------------------------------------------
// Persisted conversations with content of the active project, plus the
// ACTIVE confidential one (session-only, never in visibleConversations) —
// the user must be able to see, save and delete the conversation they are
// in. Most recent first.
const listConvs = computed<ConversationRow[]>(() => {
  const cs = store.visibleConversations
  const c = store.activeConversation
  if (c?.confidential) return [c, ...cs.filter((x) => x.id !== c.id)]
  return cs
})

// --- recency groups --------------------------------------------------------------
function groupOf(ts: number): 'today' | 'yesterday' | 'older' {
  const d = new Date(ts)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return 'today'
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return 'yesterday'
  return 'older'
}

const groups = computed(() => {
  const order: Array<'today' | 'yesterday' | 'older'> = ['today', 'yesterday', 'older']
  const buckets: Record<string, ConversationRow[]> = { today: [], yesterday: [], older: [] }
  for (const conv of listConvs.value) {
    if (matches(conv)) buckets[groupOf(conv.updatedAt)].push(conv)
  }
  return order
    .map((g) => ({ label: t(`sidebar.${g}`), items: buckets[g] }))
    .filter((g) => g.items.length > 0)
})

function convTitle(conv: ConversationRow): string {
  return conv.confidential ? t('chat.ctxTitle') : conv.title || t('chat.untitled')
}
</script>

<template>
  <aside class="sidebar" aria-label="Conversations">
    <div class="sb-head">
      <button
        class="icon-btn"
        data-testid="collapse-sidebar"
        :aria-label="t('sidebar.collapse')"
        @click="emit('toggle')"
      >
        <Icon name="panel" />
      </button>
      <span class="brand">
        <img
          class="b-hat"
          :src="brandUrl('hat', theme === 'day')"
          alt=""
          aria-hidden="true"
        />
        <b>{{ t('app.name') }}</b>
      </span>
    </div>

    <!-- New conversation is the main button; the confidential one sits
         next to it with the domino mask (the lock is retired). -->
    <div class="sb-new">
      <button class="btn" type="button" data-testid="new-conversation" @click="emit('new-conv')">
        <Icon name="plus" stroke-width="2" />
        {{ t('chat.new') }}
      </button>
      <button
        class="btn lock"
        type="button"
        data-testid="new-confidential"
        :aria-label="t('chat.newConfidential')"
        :title="t('chat.newConfidential')"
        @click="emit('new-conf')"
      >
        <Icon name="mask" fill="currentColor" stroke="none" fill-rule="evenodd" />
      </button>
    </div>

    <div class="sb-scroll">
      <!-- Projects: Clea + three, active takes the last place if absent. -->
      <section class="sb-block" data-testid="proj-block">
        <h2 class="sb-t">{{ t('sidebar.projects') }}</h2>
        <div v-for="p in shownProjects" :key="p.id" class="it" :class="{ on: p.id === projects.activeId }">
          <button
            class="go"
            type="button"
            data-testid="project"
            :title="p.name"
            :aria-current="p.id === projects.activeId ? 'true' : undefined"
            @click="emit('switch-project', p.id)"
          >
            <!-- root = the star, other projects = a folder, in the shared
                 .wi-ico circle (Clea is the home scope). -->
            <ProjectIcon :id="p.id" />
            <span class="clip">{{ p.name }}</span>
          </button>
          <!-- The gear is a sibling of the row (not nested), and only the
               active project keeps one on touch screens. -->
          <button
            v-if="p.id === projects.activeId || !isMobile"
            class="icon-btn sub"
            type="button"
            data-testid="project-gear"
            :aria-label="t('projects.settings')"
            :title="t('projects.settings')"
            @click="emit('project-settings', p.id)"
          >
            <Icon name="sliders" />
          </button>
        </div>
        <!-- All projects (n) when more than four, otherwise straight to
             "new project". -->
        <div class="it quiet">
          <button
            class="go"
            type="button"
            data-testid="all-projects-btn"
            @click="projects.projects.length > 4 ? emit('all-projects') : emit('new-project')"
          >
            <Icon v-if="projects.projects.length > 4" name="folder" aria-hidden="true" />
            <Icon v-else name="plus" stroke-width="2" aria-hidden="true" />
            <span class="clip">{{ allLabel }}</span>
          </button>
        </div>
      </section>

      <!-- The conversation history under its own search (v1: the search
           moved next to the list it filters). -->
      <section class="sb-block">
        <h2 class="sb-t">{{ t('sidebar.conversations') }}</h2>
        <div class="find">
          <Icon name="search" aria-hidden="true" />
          <input
            v-model="query"
            type="search"
            data-testid="conv-search"
            :placeholder="t('sidebar.search')"
            :aria-label="t('sidebar.search')"
            autocomplete="off"
          />
          <button
            v-if="query"
            class="icon-btn"
            type="button"
            data-testid="conv-search-clear"
            :aria-label="t('sidebar.clear')"
            @click="query = ''"
          >
            <Icon name="close" stroke-width="2" />
          </button>
        </div>
        <nav class="hist" data-testid="conv-list" aria-label="History">
          <p v-if="groups.length === 0" class="none" data-testid="hist-empty">
            {{ query ? tf('sidebar.noResults', { q: query }) : t('sidebar.noConversations') }}
          </p>
          <div v-for="g in groups" :key="g.label" class="hg">
            <h3 class="sb-t">{{ g.label }}</h3>
            <div v-for="conv in g.items" :key="conv.id" class="it" :class="{ on: conv.id === store.activeId, menu: convMenuId === conv.id }">
              <button
                class="go"
                type="button"
                :data-testid="`conv-${conv.id}`"
                :title="convTitle(conv)"
                :aria-current="conv.id === store.activeId ? 'page' : undefined"
                @click="convMenuId = null; emit('open-conv', conv.id)"
              >
                <Icon v-if="conv.confidential" name="mask" class="mask-ico" fill="currentColor" stroke="none" fill-rule="evenodd" />
                <span class="clip">{{ convTitle(conv) }}</span>
              </button>
              <!-- The "…" is a SIBLING of the row button (the nested
                   role=button was invalid) and stays in view on touch. -->
              <Menu
                :model-value="convMenuId === conv.id"
                align="right"
                :label="convTitle(conv)"
                @update:model-value="convMenuId = $event ? conv.id : null"
              >
                <template #trigger>
                  <button
                    class="icon-btn sub"
                    type="button"
                    data-testid="conv-menu"
                    :aria-label="t('projects.menu')"
                    :aria-haspopup="'menu'"
                  >
                    <Icon name="dots" stroke-width="2.8" />
                  </button>
                </template>
                <div class="mg">
                  <button
                    v-if="conv.confidential && store.messages.length > 0"
                    class="mi"
                    type="button"
                    data-testid="conv-save"
                    @click="convMenuId = null; emit('save-conv')"
                  >
                    <Icon name="save" />
                    <span class="tx">{{ t('chat.ctxSave') }}</span>
                  </button>
                  <button
                    v-else-if="!conv.confidential"
                    class="mi"
                    type="button"
                    data-testid="conv-rename"
                    @click="convMenuId = null; emit('rename-conv', conv)"
                  >
                    <Icon name="pencil" />
                    <span class="tx">{{ t('chat.rename') }}</span>
                  </button>
                  <button
                    class="mi bad"
                    type="button"
                    data-testid="conv-delete"
                    @click="convMenuId = null; emit('delete-conv', conv.id)"
                  >
                    <Icon name="bin" />
                    <span class="tx">{{ t('chat.delete') }}</span>
                  </button>
                </div>
              </Menu>
            </div>
          </div>
        </nav>
      </section>
    </div>

    <div class="sb-foot">
      <div class="it">
        <button
          class="go"
          type="button"
          data-testid="open-settings"
          @click="emit('open-settings')"
        >
          <Icon name="sliders" aria-hidden="true" />
          <span class="clip">{{ t('sidebar.settings') }}</span>
        </button>
      </div>
    </div>
  </aside>
</template>
