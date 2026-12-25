// One settings frame: the general
// settings (SettingsPanel.vue) and the project settings
// (ProjectSettings.vue) each carried their own copy of the frame — scrim,
// panel, Escape and the phone's Back button, the "unsaved changes"
// question, the "All saved" foot, the focus given back, a plural helper,
// and the panel CSS. SettingsFrame.vue holds it once; both panels fill it.
//   node --test tests/settings-frame.test.ts
import test from 'node:test'
import assert from 'node:assert'
import { readFileSync, existsSync } from 'node:fs'

const comp = (f: string) => new URL(`../src/components/${f}`, import.meta.url)
const src = (f: string) => readFileSync(comp(f), 'utf8')
const PANELS = ['SettingsPanel.vue', 'ProjectSettings.vue']

test('SettingsFrame.vue exists and both panels use it', () => {
  assert.ok(existsSync(comp('SettingsFrame.vue')))
  for (const f of PANELS) assert.match(src(f), /import SettingsFrame from '\.\/SettingsFrame\.vue'/, f)
})

test('the frame lives in SettingsFrame only, not in the panels', () => {
  const frameOnly: [string, RegExp][] = [
    ['the Escape listener', /addEventListener\('keydown'/],
    ['the close question', /settings\.ask\./],
    ['the foot text', /settings\.foot\./],
    ['the scrim', /gs-scrim/],
    ['the Back-button layer of the panel', /openLayer\(\(\) => askClose/],
    ['the focus given back', /opener\??\.focus\(\)/],
  ]
  const frame = src('SettingsFrame.vue')
  for (const [what, re] of frameOnly) {
    assert.match(frame, re, `SettingsFrame has ${what}`)
    for (const f of PANELS) assert.doesNotMatch(src(f), re, `${f} still has ${what}`)
  }
})

test('the panel CSS is written once', () => {
  for (const sel of ['.gs {', '.gs-head {', '.gs-pane {', '.gs-foot {', '.grp-t {', '.note {']) {
    const both = PANELS.filter((f) => src(f).includes(sel))
    assert.ok(both.length < 2, `${sel} defined in both panels`)
  }
})

test('one plural helper, in i18n', async () => {
  const { plural } = await import('../src/lib/i18n.ts')
  assert.strictEqual(typeof plural, 'function')
  for (const f of PANELS) assert.doesNotMatch(src(f), /const plural\b/, f)
})
