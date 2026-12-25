// Compare the computed styles of an app element with its mockup twin.
//
// Green behavior tests only prove that elements exist; this catches the
// "looks wrong" bugs (an unsized icon, a lost wrapper class, a gray text
// that should be ink). A test opens the mockup in a second page of the
// same context (same viewport), plays a mockup state, then compares
// pairs of elements: styleDiff(appLocator, mockLocator) returns one line
// per property that differs, [] when they match.
//
// Sizes that follow the content (width/height of a text block) are not
// compared by default; pass SIZE for elements with a fixed size (icons,
// buttons). Pixel values match within half a pixel.
import { pathToFileURL } from 'node:url'
import type { BrowserContext, Locator, Page } from '@playwright/test'

export const BOX = [
  'display', 'position', 'box-sizing', 'flex-direction', 'align-items', 'justify-content', 'gap',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin-top', 'margin-bottom',
  'border-top-width', 'border-top-style', 'border-top-color',
  'border-left-width', 'border-left-style', 'border-left-color',
  'border-top-left-radius', 'background-color', 'overflow-x', 'overflow-y',
]
export const TEXT = [
  'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
  'letter-spacing', 'text-transform', 'text-align', 'white-space',
]
export const SIZE = ['width', 'height', 'min-height', 'max-width']
export const DEFAULT = [...BOX, ...TEXT]

/** Open a mockup file of e2e/mockups in a new page of `context`. */
export async function openMockup(context: BrowserContext, file: string, size: { width: number; height: number }): Promise<Page> {
  const page = await context.newPage()
  await page.setViewportSize(size)
  await page.goto(pathToFileURL(`${process.cwd()}/e2e/mockups/${file}`).href)
  await page.evaluate(() => document.fonts.ready)
  return page
}

function read(l: Locator, props: string[]) {
  return l.evaluate((e, props) => {
    const s = getComputedStyle(e)
    return Object.fromEntries(props.map((p) => [p, s.getPropertyValue(p)]))
  }, props)
}

/** Colors serialize differently by how they were computed (color-mix
 *  via a var() chain vs. directly): parse rgb(), rgba(), color(srgb …)
 *  and oklab(…) to [r, g, b in 0-255, alpha in 0-1]. */
function toRgba(c: string): [number, number, number, number] | null {
  const m = /^(rgba?|color|oklab)\(([^)]*)\)$/.exec(c.trim())
  if (!m) return null
  const v = m[2].replace(/^srgb /, '').split(/[\s,/]+/).filter(Boolean).map(Number)
  if (v.length < 3 || v.some(Number.isNaN)) return null
  const alpha = v[3] ?? 1
  if (m[1] === 'color') return [v[0] * 255, v[1] * 255, v[2] * 255, alpha]
  if (m[1] !== 'oklab') return [v[0], v[1], v[2], alpha]
  // Oklab -> linear sRGB -> sRGB (Björn Ottosson).
  const [L, a, b] = v
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
  const chan = (x: number) => Math.max(0, Math.min(1, x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055)) * 255
  return [
    chan(4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s),
    chan(-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s),
    chan(-0.0041960863 * l - 0.7034186147 * mm + 1.7076147010 * s),
    alpha,
  ]
}

/** Within one step per channel, and one hundredth of opacity. */
export function sameColor(a: string, b: string): boolean {
  const pa = toRgba(a)
  const pb = toRgba(b)
  if (!pa || !pb) return false
  return pa.every((v, i) => Math.abs(v - pb[i]) <= (i === 3 ? 0.01 : 1))
}

function same(prop: string, a: string, b: string): boolean {
  if (a === b) return true
  if (sameColor(a, b)) return true
  // First family only: fallback lists differ between files.
  if (prop === 'font-family') return a.split(',')[0].replace(/["']/g, '').trim() === b.split(',')[0].replace(/["']/g, '').trim()
  const pa = /^(-?[\d.]+)px$/.exec(a)
  const pb = /^(-?[\d.]+)px$/.exec(b)
  if (pa && pb) return Math.abs(Number(pa[1]) - Number(pb[1])) <= 0.5
  return false
}

// Values that compute differently but render the same.
const EQUIV: Record<string, string[][]> = { 'justify-content': [['normal', 'flow-start', 'flex-start', 'start']] }
const equiv = (prop: string, a: string, b: string) => (EQUIV[prop] ?? []).some((g) => g.includes(a) && g.includes(b))

/** One line per differing property: "prop: app X ≠ mockup Y". */
export async function styleDiff(app: Locator, mock: Locator, props: string[] = DEFAULT): Promise<string[]> {
  // A border side of width 0 on both sides draws nothing: its color and
  // style do not matter.
  const extra = ['border-top-width', 'border-left-width']
  const [a, b] = await Promise.all([read(app, [...props, ...extra]), read(mock, [...props, ...extra])])
  const invisible = (p: string) => {
    const side = /^border-(top|left)-(color|style)$/.exec(p)?.[1]
    return side ? a[`border-${side}-width`] === '0px' && b[`border-${side}-width`] === '0px' : false
  }
  return props
    .filter((p) => !same(p, a[p], b[p]) && !equiv(p, a[p], b[p]) && !invisible(p))
    .map((p) => `${p}: app ${a[p]} ≠ mockup ${b[p]}`)
}

/** Blur whatever has the focus on both pages: only one page of a context
 *  really holds the focus, so :focus styles would differ for no reason. */
export async function blurBoth(app: Page, mock: Page): Promise<void> {
  for (const p of [app, mock]) await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
}

/** Same, after hovering both elements (pointer left on each page). */
export async function hoverStyleDiff(app: Locator, mock: Locator, props: string[] = DEFAULT): Promise<string[]> {
  await app.hover()
  await mock.hover()
  return styleDiff(app, mock, props)
}
