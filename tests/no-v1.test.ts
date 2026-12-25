// Sync V2— V1 is gone: no snapshot merge, no
// forks, no whole-database apply. (The v5 `legacy:` mid backfill in db.ts
// stays: it is a past schema migration, and tree.ts keeps its fallback
// for a row that never got a mid.)
//   node --test tests/no-v1.test.ts
import test from 'node:test'
import assert from 'node:assert'
import { existsSync, readFileSync } from 'node:fs'

const src = (p: string) => new URL(`../src/${p}`, import.meta.url)

test('the V1 sync modules are removed', () => {
  for (const f of ['merge', 'apply', 'capture', 'protocol', 'types'])
    assert.ok(!existsSync(src(`lib/sync/${f}.ts`)), `lib/sync/${f}.ts still exists`)
})

test('no fork vocabulary left', () => {
  assert.doesNotMatch(readFileSync(src('lib/i18n.ts'), 'utf8'), /forkSuffix/)
  assert.doesNotMatch(readFileSync(src('lib/db.ts'), 'utf8'), /forkOf/)
})
