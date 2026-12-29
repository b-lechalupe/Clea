// SVG rasterization: dimension extraction (pure, Node-testable).
//   node --test tests/svg-raster.test.ts
// rasterizeSvg itself needs Image/canvas and is covered by the e2e
// images spec, not here. parseSvgDimensions reads only the first <svg>
// opening tag: plain/px width+height win over viewBox; viewBox is the
// fallback when both are missing or non-numeric (e.g. percentages);
// anything without two positive dimensions from one source is null.
import test from 'node:test'
import assert from 'node:assert'
import { parseSvgDimensions } from '../src/lib/svg-raster.ts'

test('parseSvgDimensions: plain width and height', () => {
  assert.deepStrictEqual(parseSvgDimensions('<svg width="200" height="100"></svg>'), { width: 200, height: 100 })
})

test('parseSvgDimensions: px suffix and decimals', () => {
  assert.deepStrictEqual(parseSvgDimensions('<svg width="200.5px" height="100.25px"></svg>'), {
    width: 200.5,
    height: 100.25,
  })
})

test('parseSvgDimensions: single-quoted attributes', () => {
  assert.deepStrictEqual(parseSvgDimensions("<svg width='640' height='480'></svg>"), { width: 640, height: 480 })
})

test('parseSvgDimensions: viewBox only', () => {
  assert.deepStrictEqual(parseSvgDimensions('<svg viewBox="0 0 320 240"></svg>'), { width: 320, height: 240 })
})

test('parseSvgDimensions: viewBox with commas and negative origin', () => {
  assert.deepStrictEqual(parseSvgDimensions('<svg viewBox="-10,-20,300,150"></svg>'), { width: 300, height: 150 })
})

test('parseSvgDimensions: XML declaration before the svg tag', () => {
  assert.deepStrictEqual(
    parseSvgDimensions('<?xml version="1.0"?>\n<svg width="40" height="30"></svg>'),
    { width: 40, height: 30 },
  )
})

test('parseSvgDimensions: width/height win over viewBox', () => {
  assert.deepStrictEqual(
    parseSvgDimensions('<svg width="100" height="50" viewBox="0 0 200 400"></svg>'),
    { width: 100, height: 50 },
  )
})

test('parseSvgDimensions: percentage dimensions fall back to viewBox', () => {
  assert.deepStrictEqual(
    parseSvgDimensions('<svg width="100%" height="100%" viewBox="0 0 800 600"></svg>'),
    { width: 800, height: 600 },
  )
})

test('parseSvgDimensions: null without two positive dimensions', () => {
  assert.strictEqual(parseSvgDimensions(''), null)
  assert.strictEqual(parseSvgDimensions('not svg at all'), null)
  assert.strictEqual(parseSvgDimensions('<svg></svg>'), null)
  assert.strictEqual(parseSvgDimensions('<svg width="100"></svg>'), null)
  assert.strictEqual(parseSvgDimensions('<svg height="100"></svg>'), null)
  assert.strictEqual(parseSvgDimensions('<svg width="100%" height="100%"></svg>'), null)
  assert.strictEqual(parseSvgDimensions('<svg width="0" height="100"></svg>'), null)
  assert.strictEqual(parseSvgDimensions('<svg width="-5" height="100"></svg>'), null)
  assert.strictEqual(parseSvgDimensions('<svg width="wide" height="100"></svg>'), null)
  assert.strictEqual(parseSvgDimensions('<svg viewBox="0 0 100"></svg>'), null)
  assert.strictEqual(parseSvgDimensions('<svg viewBox="0 0 0 100"></svg>'), null)
  assert.strictEqual(parseSvgDimensions('<svg viewBox="0 0 -100 100"></svg>'), null)
})
