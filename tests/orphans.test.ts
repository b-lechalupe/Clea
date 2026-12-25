// No orphans: nothing in src that nothing uses. The generic checks keep
// new orphans out.
//   node --test tests/orphans.test.ts
import test from 'node:test'
import assert from 'node:assert'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const walk = (d: string, out: string[] = []): string[] => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(ts|vue|mjs)$/.test(e.name)) out.push(p)
  }
  return out
}
const src = walk('src')
// e2e/SYNC-TEST.html (the m6 harness) imports src modules too.
const everywhere = [...src, ...walk('tests'), ...walk('e2e'), ...walk('tools'), 'e2e/SYNC-TEST.html', 'index.html']
const text = new Map(everywhere.map((p) => [p, readFileSync(p, 'utf8')]))

// Kept on purpose: the Perplexity adapter returns with the desktop build
// (the browser fails its CORS preflight — see src/main.ts).
const KEPT = new Set(['registerPerplexity'])

test('FooterBar.vue is gone (the frame and .gs-foot replaced it)', () => {
  assert.ok(!existsSync('src/components/FooterBar.vue'))
})

test('every exported function or constant is imported somewhere', () => {
  const orphans: string[] = []
  for (const p of src.filter((f) => f.endsWith('.ts'))) {
    for (const m of text.get(p)!.matchAll(/^export (?:async )?(?:function|const|let|class) (\w+)/gm)) {
      if (KEPT.has(m[1])) continue
      const re = new RegExp(`\\b${m[1]}\\b`)
      // Exported for its tests is fine; exported for no one is not: delete
      // it if its own file does not use it either, else drop "export".
      if (!everywhere.some((q) => q !== p && re.test(text.get(q)!))) orphans.push(`${p}: ${m[1]}`)
    }
  }
  assert.deepStrictEqual(orphans, [])
})

test('every i18n string is used', () => {
  const i18n = text.get('src/lib/i18n.ts')!
  const keys = [...new Set([...i18n.matchAll(/^\s+'([\w.-]+)':/gm)].map((m) => m[1]))]
  const code = src.filter((p) => p !== 'src/lib/i18n.ts').map((p) => text.get(p)!).join('\n')
  const prefixes = [...code.matchAll(/[tf]\(`([\w.-]+)\$\{/g)].map((m) => m[1])
  const unused = keys.filter((k) => !code.includes(`'${k}'`) && !code.includes(`"${k}"`) && !prefixes.some((pre) => k.startsWith(pre)))
  assert.deepStrictEqual(unused, [])
})

test('style.css: no rule for a class nothing carries', () => {
  const css = readFileSync('src/style.css', 'utf8')
  // Not .pv-md / .pv-html: MarkdownView sets them as `pv-${kind}`.
  const dead = ['glyph', 'menu-section', 'plus-pill', 'plus-model', 'badge', 'sugg-grid', 'card-sugg']
    .filter((c) => new RegExp(`\\.${c}\\b`).test(css))
  if (/button\.primary\.ghost/.test(css)) dead.push('button.primary.ghost')
  assert.deepStrictEqual(dead, [])
})

// Left over by brand kit 04: the grain overlay, the blinking cursor (the
// quill replaced it), the script that fetched the old fonts.
test('nothing left of the look before kit 04', () => {
  const css = readFileSync('src/style.css', 'utf8')
  const left = ['grain', 'cursor'].filter((c) => new RegExp(`\\.${c}\\b`).test(css)).map((c) => `style.css: .${c}`)
  if (/class="grain"/.test(text.get('index.html')!)) left.push('index.html: .grain')
  for (const p of walk('tools')) if (/Figtree|Lora/.test(text.get(p)!)) left.push(`${p}: the old fonts`)
  assert.deepStrictEqual(left, [])
})

test('typography.css: every class is carried by something', () => {
  const css = readFileSync('src/styles/typography.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  // Selectors only: what stands before a "{" (".5em" and "opsz.css" do not).
  const classes = new Set([...css.matchAll(/([^{};]+)\{/g)].flatMap((m) => [...m[1].matchAll(/\.([a-z][\w-]*)/g)].map((c) => c[1])))
  const code = src.map((p) => text.get(p)!).join('\n')
  // .footnotes would come from the Markdown renderer, not from a template.
  const unused = [...classes].filter((c) => c !== 'footnotes' && !new RegExp(`(?<![\\w-])${c}(?![\\w-])`).test(code))
  assert.deepStrictEqual(unused, [])
})

test('no type package for a library that ships its own types', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.ok(!('@types/dompurify' in (pkg.devDependencies ?? {})), 'DOMPurify 3 ships its types')
})
