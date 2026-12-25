// Sync V2 — the store refresh after an apply, IN PLACE.
//
// refreshAfterSync(cs) runs once the apply's transaction committed, when a
// Pinia is active (the node tests and a headless harness drive applyV2 as a
// plain DB write). It is the whole UI half of a sync, and it has ONE rule:
// patch, never replace.
//
//   * never `setActive()` — V1 reloaded the open conversation through it,
//     which emptied `messages`, re-rendered the thread and threw the reader
//     elsewhere in it (a bug seen on a phone);
//   * never reassign an array — `chat.conversations`, `projects.projects`
//     and `chat.messages` keep their identity, the rows keep their objects
//     and the v-for keys keep their DOM nodes: nothing the reader is
//     looking at is rebuilt, so the scroll position survives.
//
// The open conversation is patched from what the database now holds, by mid:
// a row the reader already has is not touched, a row continuing the SHOWN
// path is appended, a row on another branch changes nothing on screen (only
// the sibling count — the tree getter reads `nodes`).
//
// The deferral: while a stream runs, the shown path belongs to that turn and
// the reader is mid-answer. The patch is then remembered by the chat store
// and applied at the stream end (`chat.flushSyncPatch`), never during.

import { getActivePinia } from 'pinia'
import { useChatStore } from '../../stores/chat.ts'
import { useProjectsStore } from '../../stores/projects.ts'
import { useSettingsStore, type Settings } from '../../stores/settings.ts'
import { kvGet } from '../db.ts'
import { lang } from '../i18n.ts'
import { refreshRag } from '../rag/rag.ts'
import type { Changeset } from './merge-v2.ts'

/** Splice the deleted, assign the changed, push the new ones — on the SAME
 *  array, so `store.conversations === previous` and every row keeps its
 *  object (the UI keys off them). Re-sorted only when the order actually
 *  moved (a new row, a version bump): a no-op sync sorts nothing. */
function patchInPlace<T extends { id: string }>(
  list: T[],
  rows: T[],
  deleted: string[],
  order: (a: T, b: T) => number,
): void {
  const dead = new Set(deleted)
  for (let i = list.length - 1; i >= 0; i--) if (dead.has(list[i].id)) list.splice(i, 1)
  for (const row of rows) {
    const at = list.findIndex((r) => r.id === row.id)
    if (at < 0) list.push(row)
    else Object.assign(list[at], row)
  }
  for (let i = 1; i < list.length; i++) {
    if (order(list[i - 1], list[i]) <= 0) continue
    list.sort(order)
    break
  }
}

/**
 * Refresh the stores from what an apply just wrote, without moving the UI.
 *
 * A failure here is a UI failure, never a data one — the caller wraps it.
 */
export async function refreshAfterSync(cs: Changeset): Promise<void> {
  // No Pinia: nothing is on screen (node tests, a headless harness).
  if (!getActivePinia()) return

  // The shared settings landed: the apply already patched kv "app" inside its
  // transaction, so the store takes what the database now holds — the chosen
  // addresses and the consents in it are this device's own.
  if (cs.settings) {
    const settings = useSettingsStore()
    const app = await kvGet<Settings>('app')
    if (app) {
      Object.assign(settings.settings, app)
      lang.value = app.language
    }
  }

  const projects = useProjectsStore()
  patchInPlace(projects.projects, cs.projects, cs.deletes.projects, (a, b) => a.createdAt - b.createdAt)
  // The project the app sat on died on the other device: root is the home,
  // and it is never deleted. The chat side then opens a fresh conversation.
  if (cs.deletes.projects.includes(projects.activeId)) projects.setActive('root')

  const chat = useChatStore()
  patchInPlace(chat.conversations, cs.conversations, cs.deletes.conversations, (a, b) => b.updatedAt - a.updatedAt)
  // A synced conversation row is a persisted row, and a persisted row has
  // content — so the menu lists it (that is what `contentIds` means).
  for (const c of cs.conversations) chat.contentIds.add(c.id)
  // The same house call a local delete makes: a sync delete tombstones too,
  // so a turn still streaming into one of them writes no row back.
  chat.noteDeletedConversations(cs.deletes.conversations)

  // A peer's notes just landed in Dexie: put them in the search index.
  refreshRag()

  // A confidential session is never persisted, never synced — its
  // reader is left exactly as it is, list and thread included.
  if (chat.activeConversation?.confidential) return

  const active = chat.conversations.find((c) => c.id === chat.activeId)
  if (!active) {
    // Deleted on the other device (or its project went with it): never sit
    // on an empty state — a fresh conversation opens, as V1 did.
    await chat.createConversation(false)
    return
  }
  await chat.applySyncPatch(active.id)
}
