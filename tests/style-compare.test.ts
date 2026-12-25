// The mockup comparator (e2e/helpers/style-compare.ts): colors written
// differently match, colors that look different do not.
//   node --test tests/style-compare.test.ts
import test from 'node:test'
import assert from 'node:assert'
import { sameColor } from '../e2e/helpers/style-compare.ts'

test('the same color in another notation matches', () => {
  assert.ok(sameColor('rgb(63, 91, 58)', 'color(srgb 0.247059 0.356863 0.227451)'))
  assert.ok(sameColor('rgba(30, 34, 30, 0.12)', 'color(srgb 0.117647 0.133333 0.117647 / 0.12)'))
  assert.ok(sameColor('oklab(1 0 0 / 0.5)', 'rgba(255, 255, 255, 0.5)'))
})

test('another opacity is another color, in every notation', () => {
  assert.ok(!sameColor('rgba(30, 34, 30, 0.12)', 'rgba(30, 34, 30, 0.22)'))
  assert.ok(!sameColor('color(srgb 0.1 0.1 0.1 / 0.12)', 'color(srgb 0.1 0.1 0.1 / 0.22)'))
  assert.ok(!sameColor('oklab(0.9 0 0 / 0.18)', 'oklab(0.9 0 0 / 0.6)'))
  assert.ok(!sameColor('rgba(0, 0, 0, 0)', 'rgb(0, 0, 0)'))
})

test('another hue is another color; what is not a color never matches', () => {
  assert.ok(!sameColor('rgb(63, 91, 58)', 'rgb(169, 80, 45)'))
  assert.ok(!sameColor('none', 'auto'))
})
