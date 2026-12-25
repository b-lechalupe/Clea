// Projects store (Pinia) — .
//
// a project is a namespace: its conversations, its RAG, its
// user-owned system prompt and its default model. There is
// always a root project (id "root", the home scope) that is seeded
// on first boot and can never be renamed or deleted.
//
// This store owns the project LIST and which project is ACTIVE. The chat
// store coordinates switching: switching projects opens a fresh
// conversation in the new project (see its switchProject action).

import { defineStore } from 'pinia'
import { db, uid, recordTombstone, type ProjectRow } from '../lib/db.ts'
import { useSettingsStore } from './settings.ts'
import { useChatStore } from './chat.ts'
import { refreshRag } from '../lib/rag/rag.ts'

export const useProjectsStore = defineStore('projects', {
  state: () => ({
    loaded: false,
    /** All projects, in creation order (root first — seeded on init). */
    projects: [] as ProjectRow[],
    /** Active project. Conversations and the composer target it. */
    activeId: 'root' as string,
  }),

  getters: {
    active(state): ProjectRow | null {
      return state.projects.find((p) => p.id === state.activeId) ?? null
    },
    /** Model of the active project, read from state so conversation
     *  creation stays synchronous (no IndexedDB read on that path). */
    activeModel(state): string {
      return state.projects.find((p) => p.id === state.activeId)?.model ?? ''
    },
  },

  actions: {
    /** Ensure the root project exists and load everything. Boot only. */
    async init(): Promise<void> {
      if (!(await db.projects.get('root'))) {
        const s = useSettingsStore().settings
        await db.projects.add({
          id: 'root',
          name: 'Clea',
          systemPrompt: '',
          model: s.chatModel,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
      }
      this.projects = await db.projects.orderBy('createdAt').toArray()
      this.loaded = true
    },

    /** Switch the active project (sync part only; chat coordination is
     *  the chat store's job). Unknown ids are ignored. */
    setActive(id: string): void {
      if (id !== 'root' && !this.projects.some((p) => p.id === id)) return
      this.activeId = id
    },

    /** create a project. Its default model inherits the root's. */
    async createProject(name: string): Promise<ProjectRow | null> {
      const clean = name.trim()
      if (!clean) return null
      const root = await db.projects.get('root')
      const row: ProjectRow = {
        id: uid(),
        name: clean,
        systemPrompt: '',
        model: root?.model ?? '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      await db.projects.add(row)
      this.projects.push(row)
      return row
    },

    /** Rename a project (the root keeps its name). */
    async renameProject(id: string, name: string): Promise<void> {
      const clean = name.trim()
      if (id === 'root' || !clean) return
      await db.projects.update(id, { name: clean, updatedAt: Date.now() })
      const p = this.projects.find((x) => x.id === id)
      if (p) p.name = clean
    },

    /** the project's default model — what its new conversations start on. */
    async setProjectModel(id: string, model: string): Promise<void> {
      const clean = model.trim()
      if (!clean) return
      await db.projects.update(id, { model: clean, updatedAt: Date.now() })
      const p = this.projects.find((x) => x.id === id)
      if (p) p.model = clean
    },

    /** the project's system prompt. Empty means "no prompt" —
     *  the assistant then behaves generically (the user owns
     *  the whole prompt, there is no built-in persona). */
    async setSystemPrompt(id: string, prompt: string): Promise<void> {
      await db.projects.update(id, { systemPrompt: prompt, updatedAt: Date.now() })
      const p = this.projects.find((x) => x.id === id)
      if (p) p.systemPrompt = prompt
    },

    /** delete a project (a hard delete): the project, its
     *  conversations and their messages. The root cannot be deleted. */
    async deleteProject(id: string): Promise<void> {
      if (id === 'root') return
      // (b): a tool in flight (wiki_create, …) would commit AFTER the
      // delete — an orphan in a dead namespace. Flag the conversations
      // deleted BEFORE aborting: the streaming finally unwinds in parallel
      // with this delete and its guard must already hold, or it persists
      // (and re-titles) the tombstoned conversation. Then stop its turn.
      const chatStore = useChatStore()
      // In-memory ids to tombstone even if their row was never written
      // (a streaming conversation whose first write the guard below
      // already blocked). Unioned with the DB rows inside the transaction.
      const flagged: string[] = []
      if (chatStore.activeConversation?.projectId === id) {
        flagged.push(...chatStore.conversations.filter((c) => c.projectId === id).map((c) => c.id))
        chatStore.noteDeletedConversations(flagged)
        chatStore.stop()
      }
      await db.transaction('rw', [db.projects, db.conversations, db.messages, db.tombstones, db.wiki, db.wikiRevisions], async () => {
        const convs = await db.conversations.where('projectId').equals(id).toArray()
        // Flag INSIDE the delete transaction (see deleteConversation) —
        // a turn streaming in one of these conversations must not write
        // it back (see the stop() above and noteDeletedConversations).
        // Tombstone the UNION of DB rows and flagged ids — a
        // mid-stream conversation may still have no row (its write was
        // blocked early), but it must still get its tombstone.
        const ids = [...new Set([...convs.map((c) => c.id), ...flagged])]
        if (ids.length) useChatStore().noteDeletedConversations(ids)
        for (const c of convs) await db.messages.where('conversationId').equals(c.id).delete()
        // Sync: tombstone the project AND its conversations, else a
        // merge would resurrect them under a deleted project.
        await recordTombstone(`proj:${id}`)
        for (const cid of ids) await recordTombstone(`conv:${cid}`)
        await db.conversations.bulkDelete(convs.map((c) => c.id))
        // The wiki is now in the sync snapshot — its notes (and their
        // revision history) die with the project too, tombstoned the same
        // way deleteWikiEntry does, or they would keep syncing to every
        // device from a namespace nothing can reach any more.
        const notes = await db.wiki.where('namespace').equals(id).toArray()
        for (const n of notes) {
          await db.wiki.delete(n.id)
          await db.wikiRevisions.where('entryId').equals(n.id).delete()
          await recordTombstone(`wiki:${n.id}`)
        }
        await db.projects.delete(id)
      })
      this.projects = this.projects.filter((p) => p.id !== id)
      if (this.activeId === id) this.activeId = 'root'
      // (c): the RAG worker still holds the deleted project's notes —
      // re-send the whole index from Dexie (no-op if RAG never booted).
      refreshRag()
    },
  },
})
