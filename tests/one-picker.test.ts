// One picker: the settings' choice field must not carry
// its own popover next to the chat's. ChoiceField opens the app's one
// menu primitive (Menu.vue: placement, dismissal, phone sheet) and lists
// models with the chat's ModelList.
//   node --test tests/one-picker.test.ts
import test from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'

const src = (f: string) => readFileSync(new URL(`../src/components/${f}`, import.meta.url), 'utf8')

test('ChoiceField opens Menu and lists models with ModelList', () => {
  const cf = src('ChoiceField.vue')
  assert.match(cf, /import Menu from '\.\/Menu\.vue'/)
  assert.match(cf, /import ModelList from '\.\/ModelList\.vue'/)
})

test('ChoiceField has no popover of its own (no placement, no teleport)', () => {
  const cf = src('ChoiceField.vue')
  assert.doesNotMatch(cf, /getBoundingClientRect/)
  assert.doesNotMatch(cf, /<Teleport/)
})

// One model list: one rule for "a model that can
// answer", used by the chat and both settings; ModelList pins the saved
// model the server does not list — the chat does not do it a second time.
test('isChatModel: text out, and not an embeddings model', async () => {
  const { isChatModel } = await import('../src/lib/llm.ts')
  assert.strictEqual(isChatModel({ id: 'qwen3:32b' }), true)
  assert.strictEqual(isChatModel({ id: 'nomic-embed-text' }), false)
  assert.strictEqual(isChatModel({ id: 'bge-m3', architecture: { model_type: 'embedding' } }), false)
  assert.strictEqual(isChatModel({ id: 'flux', architecture: { output_modalities: ['image'] } }), false)
})

test('no second rule, no second pin', () => {
  for (const f of ['ChatView.vue', 'SettingsPanel.vue', 'ProjectSettings.vue']) {
    assert.doesNotMatch(src(f), /!isEmbeddingModel/, f)
  }
  assert.doesNotMatch(src('ChatView.vue'), /unshift\(\{ id: current/)
})
