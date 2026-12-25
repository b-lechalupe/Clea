// Conversation exploration tools: scope is enforced by the host,
// not the schema.
//   node --test tests/conv-tools.test.ts
// Runs the real executors through executeToolCall (the exact path the
// chat takes), on fake-indexeddb with a real Pinia store. Scope is
// {home, the conversation's project} — the same two lanes as the wiki.
// A project OUT of scope exists in the database for the whole file:
// nothing the model can do may ever reveal or read it.
import 'fake-indexeddb/auto'
import test from 'node:test'
import assert from 'node:assert'
import { createPinia, setActivePinia } from 'pinia'

import { db, uid } from '../src/lib/db.ts'
import {
  confidentialToolDefinitions,
  executeToolCall,
  toolDefinitions,
} from '../src/lib/tools.ts'
import { registerConvTools } from '../src/lib/conv-tools.ts'
import { registerWikiTools } from '../src/lib/wiki-tools.ts'
import { registerAppTools } from '../src/lib/app-tools.ts'
import { useProjectsStore } from '../src/stores/projects.ts'

setActivePinia(createPinia())
registerAppTools()
registerWikiTools()
registerConvTools()

const PROJECTS = [
  { id: 'root', name: 'Clea', systemPrompt: '', model: '', createdAt: 1 },
  { id: 'p1', name: 'Studio', systemPrompt: '', model: '', createdAt: 2 },
  { id: 'p2', name: 'Foreign', systemPrompt: '', model: '', createdAt: 3 },
]

/** The turn context: a conversation living in p1 (Tools are
 *  scoped to the CONVERSATION's project, not the UI's active one). */
const turnCtx = { projectId: 'p1', signal: new AbortController().signal }

/** One tool call, exactly as the chat would make it. */
async function call(name: string, args: Record<string, unknown>, ctx = turnCtx): Promise<string> {
  return executeToolCall({ id: uid(), name, arguments: JSON.stringify(args) }, ctx)
}

let convP1 = ''
let convRoot = ''
let convP2 = ''

test.before(async () => {
  for (const p of PROJECTS) await db.projects.add({ ...p, updatedAt: p.createdAt })
  const projects = useProjectsStore()
  projects.projects = [...PROJECTS]
  projects.activeId = 'p1'

  // One conversation per lane, each with a distinct searchable fact.
  convP1 = uid()
  await db.conversations.add({ id: convP1, projectId: 'p1', title: 'Sprint notes', confidential: false, model: '', createdAt: 10, updatedAt: 10 })
  await db.messages.add({ conversationId: convP1, role: 'user', content: 'We agreed the deadline is FRIDAY.', createdAt: 10 })
  await db.messages.add({ conversationId: convP1, role: 'assistant', content: 'Noted: FRIDAY it is.', createdAt: 11 })

  convRoot = uid()
  await db.conversations.add({ id: convRoot, projectId: 'root', title: 'General chat', confidential: false, model: '', createdAt: 20, updatedAt: 20 })
  await db.messages.add({ conversationId: convRoot, role: 'user', content: 'My cat is called Biscuit.', createdAt: 20 })
  await db.messages.add({ conversationId: convRoot, role: 'assistant', content: 'Biscuit sounds nice.', createdAt: 21 })

  convP2 = uid()
  await db.conversations.add({ id: convP2, projectId: 'p2', title: 'Foreign notes', confidential: false, model: '', createdAt: 30, updatedAt: 30 })
  await db.messages.add({ conversationId: convP2, role: 'user', content: 'The secret code is TURQUOISE.', createdAt: 30 })
})

test('conv_search: finds the current project AND root, with snippets and title hits', async () => {
  const byContent = await call('conv_search', { query: 'friday' })
  assert.ok(byContent.includes(convP1))
  assert.match(byContent, /deadline is FRIDAY/)

  const byTitle = await call('conv_search', { query: 'general' })
  assert.ok(byTitle.includes(convRoot))
  assert.match(byTitle, /title match/)
})

test('conv_search: a foreign project is invisible — no hit, no leak', async () => {
  const r = await call('conv_search', { query: 'TURQUOISE' })
  assert.strictEqual(r, 'No conversations matched.')
  assert.doesNotMatch(r, /Foreign|secret code/)
  // A broad query returns in-scope lanes only.
  const broad = await call('conv_search', { query: 'the' })
  assert.doesNotMatch(broad, /Foreign notes|TURQUOISE/)
})

test('conv_read: re-reads a current-project and a root conversation', async () => {
  const r1 = await call('conv_read', { id: convP1 })
  assert.match(r1, /Conversation "Sprint notes"/)
  assert.match(r1, /\[user\] We agreed the deadline is FRIDAY\./)
  assert.match(r1, /\[assistant\] Noted: FRIDAY it is\./)
  assert.match(r1, /Studio/)

  const r2 = await call('conv_read', { id: convRoot })
  assert.match(r2, /Conversation "General chat"/)
  assert.match(r2, /Biscuit/)
  assert.match(r2, /Clea/)
})

test('conv_read: last_n keeps only the tail', async () => {
  const r = await call('conv_read', { id: convP1, last_n: 1 })
  assert.match(r, /Noted: FRIDAY it is\./)
  assert.doesNotMatch(r, /We agreed the deadline/)
})

test('conv_read: foreign and unknown ids are indistinguishable', async () => {
  assert.strictEqual(await call('conv_read', { id: convP2 }), 'No such conversation in this scope.')
  assert.strictEqual(await call('conv_read', { id: 'does-not-exist' }), 'No such conversation in this scope.')
  // And the foreign conversation is intact.
  assert.ok((await db.messages.where('conversationId').equals(convP2).first())?.content.includes('TURQUOISE'))
})

test('a root conversation sees root only — other projects stay closed', async () => {
  const rootCtx = { projectId: 'root', signal: new AbortController().signal }
  const r = await call('conv_search', { query: 'FRIDAY' }, rootCtx)
  assert.strictEqual(r, 'No conversations matched.')
  assert.strictEqual(await call('conv_read', { id: convP1 }, rootCtx), 'No such conversation in this scope.')
  // Root's own lane still works from a root conversation.
  assert.match(await call('conv_read', { id: convRoot }, rootCtx), /Biscuit/)
})

test('The confidential subset is exactly the local read-only tools', async () => {
  const all = toolDefinitions().map((d) => d.name).sort()
  assert.deepStrictEqual(all, [
    'conv_read', 'conv_search', 'project_prompt_update',
    'wiki_create', 'wiki_delete', 'wiki_open', 'wiki_search', 'wiki_update',
  ])
  const confidential = confidentialToolDefinitions().map((d) => d.name).sort()
  assert.deepStrictEqual(confidential, ['conv_read', 'conv_search', 'wiki_open', 'wiki_search'])
  // …and they really work from a confidential turn context.
  assert.match(await call('conv_search', { query: 'biscuit' }), /General chat/)
})

// conv_search by words. It used to match the WHOLE query
// as one exact substring: "deadline biscuit" found nothing, and a model that
// typed three words usually got "No conversations matched." Now: every word
// is looked up (OR), conversations are ranked by how many distinct query
// words they hold (title or messages), then title hit, then recency; case
// and accents are ignored. "*" lists the most recent conversations, like
// wiki_search's "*".
let convBudget = ''
let convResume = ''

test('conv_search words: fixtures', async () => {
  convBudget = uid()
  await db.conversations.add({ id: convBudget, projectId: 'p1', title: 'Preparation', confidential: false, model: '', createdAt: 40, updatedAt: 40 })
  await db.messages.add({ conversationId: convBudget, role: 'user', content: 'The studio budget for the café is tight.', createdAt: 40 })
  convResume = uid()
  await db.conversations.add({ id: convResume, projectId: 'p1', title: 'Misc', confidential: false, model: '', createdAt: 41, updatedAt: 41 })
  await db.messages.add({ conversationId: convResume, role: 'user', content: 'Resume tomorrow: the budget is approved.', createdAt: 41 })
})

test('conv_search words: each word is looked up (OR), not the whole query as one phrase', async () => {
  const r = await call('conv_search', { query: 'deadline biscuit' })
  assert.ok(r.includes(convP1), `the p1 conversation (deadline) is missing:\n${r}`)
  assert.ok(r.includes(convRoot), `the root conversation (Biscuit) is missing:\n${r}`)
  assert.doesNotMatch(r, /TURQUOISE|Foreign/)
})

test('conv_search words: more matching words rank first, before recency', async () => {
  const r = await call('conv_search', { query: 'budget café studio' })
  const a = r.indexOf(convBudget), b = r.indexOf(convResume)
  assert.ok(a >= 0 && b >= 0, `both budget conversations are expected:\n${r}`)
  assert.ok(a < b, `the conversation holding 3 of the words must come before the newer one holding 1:\n${r}`)
  assert.match(r, /café/, 'the snippet shows a matching word')
})

test('conv_search words: case and accents are ignored, both ways', async () => {
  const upper = await call('conv_search', { query: 'CAFE' })
  assert.ok(upper.includes(convBudget), `"CAFE" must find "café":\n${upper}`)
  const accented = await call('conv_search', { query: 'résumé' })
  assert.ok(accented.includes(convResume), `"résumé" must find "Resume":\n${accented}`)
})

test('conv_search "*": lists the most recent in-scope conversations, newest first, k-bounded', async () => {
  const all = await call('conv_search', { query: '*' })
  for (const id of [convP1, convRoot, convBudget, convResume]) assert.ok(all.includes(id), `missing ${id}:\n${all}`)
  assert.doesNotMatch(all, /Foreign notes|TURQUOISE/)
  assert.ok(all.indexOf(convResume) < all.indexOf(convBudget), `newest first:\n${all}`)
  const one = await call('conv_search', { query: '*', k: 1 })
  assert.ok(one.includes(convResume), `k=1 keeps the newest:\n${one}`)
  assert.ok(!one.includes(convBudget) && !one.includes(convP1), `k=1 keeps only one:\n${one}`)
})

test('conv_search description tells the model about "*"', () => {
  const def = toolDefinitions().find((d) => d.name === 'conv_search')
  assert.ok(def, 'conv_search is registered')
  assert.match(def!.description, /"\*"/)
})
