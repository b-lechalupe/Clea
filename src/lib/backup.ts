// Backup: export/import of the whole instance.
//
// The archive wraps captureV2() — the very state a sync session exchanges
// — so importing IS the sync merge path (applyV2): a re-import of your own
// archive is a no-op, a foreign archive MERGES (trees, markers, the shared
// settings) instead of clobbering.
//
// Two rules of its own:
//
//   * NO KEY travels: the shared settings' secrets (chatKey,
//     webSearchKey, webSearchSelfKey) are dropped from the state before it
//     is written. A file leaves the machine on a USB stick or in a mail
//     thread; the keys travel only between paired devices, over kv
//     "shared".
//   * a version 1 archive is REFUSED, not converted (KISS): the shape
//     changed (flat chains of messages vs a tree, settings per app vs one
//     shared store), so the error is one readable line and the user
//     re-exports from the old install.
//
// Importable from node (`.ts` extensions) — tests/backup-v2.test.ts runs
// it against fake-indexeddb.

import { t } from './i18n.ts'
import { applyV2 } from './sync/apply-v2.ts'
import { captureV2 } from './sync/capture-v2.ts'
import type { SyncState } from './sync/merge-v2.ts'
import type { FieldName } from './sync/shared.ts'

/** The archive file: a self-describing wrapper around the V2 sync state. */
export interface BackupFile {
  app: 'clea'
  version: 2
  exportedAt: number
  state: SyncState
}

/** The shared fields that are secrets: never written to a file. */
const SECRET_FIELDS: FieldName[] = ['chatKey', 'webSearchKey', 'webSearchSelfKey']

/** The same state, minus the key material (a copy: capture is untouched). */
function withoutKeys(state: SyncState): SyncState {
  if (!state.settings) return state
  const fields = { ...state.settings.fields }
  for (const name of SECRET_FIELDS) delete fields[name]
  return { ...state, settings: { ...state.settings, fields } }
}

/** the full local database, serialized for download. */
export async function exportBackup(): Promise<string> {
  const file: BackupFile = { app: 'clea', version: 2, exportedAt: Date.now(), state: withoutKeys(await captureV2()) }
  return JSON.stringify(file, null, 2)
}

/** parse and validate an archive. Throws a readable Error when the
 *  file is not a Clea backup, and says so in one line when it is a V1 one. */
export function parseBackup(text: string): SyncState {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(t('backup.badFile'))
  }
  const file = json as Partial<BackupFile> | null
  const version = (json as { version?: unknown } | null)?.version
  if (version === 1) throw new Error(t('backup.oldVersion'))
  const s = file?.state
  // The five row tables a V2 state must carry: an archive missing one is not
  // an archive, and the merge would read undefined as empty.
  const ok =
    file?.app === 'clea' &&
    file.version === 2 &&
    s != null &&
    [s.projects, s.conversations, s.messages, s.wiki, s.wikiRevisions].every((rows) => Array.isArray(rows))
  if (!ok || !s) throw new Error(t('backup.badFile'))
  return { ...s, tombstones: s.tombstones ?? {} }
}

/** Merge an archive into the local state. The sync path, unchanged: one
 *  transaction, the merge inside it, then the store and RAG refresh. */
export async function importBackup(text: string): Promise<void> {
  await applyV2(parseBackup(text), { now: Date.now() })
}

/** trigger a browser download of a text file (for the export). */
export function downloadText(name: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  URL.revokeObjectURL(url)
}