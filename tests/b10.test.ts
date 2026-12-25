// Deleting a project must delete its wiki notes (and their revision
// history) and tombstone them: the wiki is in the sync snapshot, so notes
// left behind would keep syncing to every device from a namespace nothing
// can reach any more.
//   node --test tests/b10.test.ts
// fake-indexeddb + real Dexie + pinia — no endpoint needed: the paths
// under test never touch the network.
import 'fake-indexeddb/auto'
import { test } from 'node:test'
import assert from 'node:assert'
import { createPinia, setActivePinia } from 'pinia'

import { db } from '../src/lib/db.ts'
import { allowedNamespaces, createWikiEntry, updateWikiEntry } from '../src/lib/wiki.ts'
import { useProjectsStore } from '../src/stores/projects.ts'

setActivePinia(createPinia())
const projects = useProjectsStore()
await projects.init()

test('Deleting a project deletes its notes and revisions, tombstones the notes', async () => {
  const p = await projects.createProject('doomed project')
  assert.ok(p)
  const note = await createWikiEntry(p.id, { title: 'Project note', content: 'v1', source: 'user' })
  // A revision too, so the history's death is proven, not assumed.
  await updateWikiEntry(note.id, allowedNamespaces(p.id), { content: 'v2', source: 'user' })
  const rootNote = await createWikiEntry('root', { title: 'Home note', content: 'keep me', source: 'user' })

  await projects.deleteProject(p.id)

  // The note and its revision history are gone…
  assert.strictEqual(await db.wiki.get(note.id), undefined)
  assert.equal((await db.wikiRevisions.where('entryId').equals(note.id).toArray()).length, 0)
  // …and the note is tombstoned (same key deleteWikiEntry uses): a
  // peer that still holds it must drop it on the next merge, not the
  // other way around.
  const keys = (await db.tombstones.toArray()).map((t) => t.key)
  assert.ok(keys.includes(`wiki:${note.id}`), 'no wiki tombstone for the project note')
  assert.ok(keys.includes(`proj:${p.id}`)) // the project's own tombstone is still there
  // Only the doomed project's namespace is affected.
  assert.ok(await db.wiki.get(rootNote.id), 'root note must survive')
  assert.strictEqual(await db.projects.get(p.id), undefined)
  assert.ok(await db.projects.get('root'))
})
