// Small duplicates (no duplicate like the choice field). One helper each,
// used everywhere:
//   * hostOf (the host of a URL, for display) lives in src/lib/url.ts —
//     SettingsPanel and WebSearchCard had a copy each; sync's own helper
//     (it drops the port to spot loopback addresses) is another thing,
//     so it gets another name.
//   * dates and times follow the app's language: one `locale()` in
//     i18n.ts, every toLocale*String call passes it (Sync's last sync and
//     its diagnostics followed the browser's language).
//   * screen queries go through useMediaQuery (ChatView called matchMedia).
//   * the brand images (day / night) are picked in one place, and the
//     "what leaves / to whom / what stays" list is DisclosureFacts.vue.
//   node --test tests/no-dups.test.ts
import test from 'node:test'
import assert from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'

const root = new URL('../src/', import.meta.url)
function files(dir: URL, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const u = new URL(e.name + (e.isDirectory() ? '/' : ''), dir)
    if (e.isDirectory()) files(u, out)
    else if (/\.(ts|vue)$/.test(e.name)) out.push(u.pathname)
  }
  return out
}
const all = files(root).map((p) => ({ p: p.slice(p.indexOf('/src/') + 1), s: readFileSync(p, 'utf8') }))

test('hostOf: one helper in src/lib/url.ts, no copy elsewhere', async () => {
  const { hostOf } = await import('../src/lib/url.ts')
  assert.strictEqual(hostOf('http://searx.lan:8080/search?q=x'), 'searx.lan:8080')
  assert.strictEqual(hostOf('https://example.org'), 'example.org')
  assert.strictEqual(hostOf('not a url'), 'not a url')
  const copies = all.filter((f) => f.p !== 'src/lib/url.ts' && /(function hostOf\b|const hostOf\s*=)/.test(f.s)).map((f) => f.p)
  assert.deepStrictEqual(copies, [])
})

test('dates: every toLocale*String call passes the app locale()', async () => {
  const { locale, lang } = await import('../src/lib/i18n.ts')
  lang.value = 'fr'
  assert.strictEqual(locale(), 'fr-FR')
  lang.value = 'en'
  assert.strictEqual(locale(), 'en-GB')
  const bad: string[] = []
  for (const f of all) {
    // The argument starts right after the match (a `[^)]*` capture stopped
    // inside `locale()` and failed every call).
    for (const m of f.s.matchAll(/toLocale(?:Date|Time)?String\(\s*/g)) {
      if (!f.s.startsWith('locale()', m.index + m[0].length)) bad.push(`${f.p}: ${f.s.slice(m.index, m.index + 60)}`)
    }
    if (f.p !== 'src/lib/i18n.ts' && /'fr-FR'/.test(f.s)) bad.push(`${f.p}: its own 'fr-FR'`)
  }
  assert.deepStrictEqual(bad, [])
})

test('screen queries: matchMedia only inside useMediaQuery', () => {
  const calls = all.filter((f) => f.p !== 'src/lib/useMediaQuery.ts' && /\bmatchMedia\(/.test(f.s)).map((f) => f.p)
  assert.deepStrictEqual(calls, [])
})

test('brand images: one place picks the day or night file', () => {
  const places = all.filter((f) => f.s.includes('/brand/')).map((f) => f.p)
  assert.ok(places.length <= 1, `the /brand/ paths are written in ${places.join(', ')}`)
})

test('disclosure facts: only DisclosureFacts.vue draws the list', () => {
  const copies = all.filter((f) => f.p !== 'src/components/DisclosureFacts.vue' && /<dl\b[^>]*\bfacts\b/.test(f.s)).map((f) => f.p)
  assert.deepStrictEqual(copies, [])
})

// Left over by the one picker (a56d99c): the old popover's helpers and
// strings, and its listbox announcement — the list is now Menu's menu.
test('no leftovers of the old choice popover', () => {
  const choice = readFileSync(new URL('../src/lib/choice.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(choice, /filterChoices|typeaheadIndex|stepIndex/)
  const i18n = readFileSync(new URL('../src/lib/i18n.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(i18n, /'choice\.(filter|loaded|close)'/)
  const cf = readFileSync(new URL('../src/components/ChoiceField.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(cf, /aria-haspopup="listbox"/)
})
