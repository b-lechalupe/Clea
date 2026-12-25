// One icon system: the same SVG was
// pasted by hand wherever it was needed — the "›" chevron 9 times, the
// close cross 7 times, pencil and bin 4 times each (29 drawings repeated
// in all). Icon.vue draws them from one registry; a drawing used in two
// places lives there, never pasted twice. MaskIcon.vue (the confidential
// mask, the only icon component so far) joins the same registry.
//   node --test tests/icons.test.ts
import test from 'node:test'
import assert from 'node:assert'
import { readFileSync, readdirSync, existsSync } from 'node:fs'

const dir = new URL('../src/', import.meta.url)
function vueFiles(d: URL, out: string[] = []): string[] {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const u = new URL(e.name + (e.isDirectory() ? '/' : ''), d)
    if (e.isDirectory()) vueFiles(u, out)
    else if (e.name.endsWith('.vue') && e.name !== 'Icon.vue') out.push(u.pathname)
  }
  return out
}

test('Icon.vue exists and the mask is one of its icons', () => {
  assert.ok(existsSync(new URL('components/Icon.vue', dir)), 'src/components/Icon.vue')
  assert.ok(!existsSync(new URL('components/MaskIcon.vue', dir)), 'MaskIcon.vue folds into Icon')
})

test('no SVG drawing is pasted in two places', () => {
  const seen = new Map<string, string[]>()
  for (const p of vueFiles(dir)) {
    const src = readFileSync(p, 'utf8')
    for (const m of src.matchAll(/<path\b[^>]*?\sd="([^"]+)"/g)) {
      const where = seen.get(m[1]) ?? []
      where.push(p.slice(p.indexOf('/src/') + 1))
      seen.set(m[1], where)
    }
  }
  const repeated = [...seen].filter(([, w]) => w.length > 1).map(([d, w]) => `${d.slice(0, 40)} ×${w.length} (${[...new Set(w)].join(', ')})`)
  assert.deepStrictEqual(repeated, [])
})
