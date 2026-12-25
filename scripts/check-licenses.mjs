// CI gate: reject non-permissive licenses in a CycloneDX SBOM.
// Usage: node scripts/check-licenses.mjs [sbom.json]
// Generate the SBOM with: npm run sbom  (cyclonedx-npm --omit dev)
//
// Policy: shipped (production) dependencies must be MIT, BSD-2/3-Clause,
// Apache-2.0, ISC or OFL-1.1. A dual-license expression is accepted when
// it offers an allowed alternative ("MPL-2.0 OR Apache-2.0" -> Apache-2.0);
// an AND expression requires every alternative to be allowed. Anything
// else (copyleft, unknown, non-SPDX name, missing license) fails the build.

import { readFileSync } from 'node:fs'

const ALLOWED = new Set(['MIT', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'ISC', 'OFL-1.1'])

const path = process.argv[2] ?? 'sbom.json'
const sbom = JSON.parse(readFileSync(path, 'utf8'))
if (sbom.bomFormat !== 'CycloneDX' || !Array.isArray(sbom.components)) {
  console.error(`Not a CycloneDX SBOM: ${path}`)
  process.exit(1)
}

const leaves = (expression) =>
  expression
    .replace(/[()]/g, ' ')
    .split(/\s+(?:AND|OR)\s+/i)
    .map((leaf) => leaf.replace(/\s+WITH\s+.*$/i, '').trim())
    .filter(Boolean)

const checkExpression = (expression) => {
  const parts = leaves(expression)
  if (!parts.length) return 'empty license expression'
  if (/\bAND\b/i.test(expression)) {
    const bad = parts.filter((leaf) => !ALLOWED.has(leaf))
    return bad.length ? `AND expression with non-allowed license(s): ${bad.join(', ')}` : null
  }
  // OR (or single leaf): at least one allowed alternative may be elected.
  return parts.some((leaf) => ALLOWED.has(leaf))
    ? null
    : `no allowed license alternative in: ${expression}`
}

const label = (c) => `${c.group ? `${c.group}/` : ''}${c.name}@${c.version ?? '?'}`

const violations = []
const histogram = {}
for (const c of sbom.components) {
  if (!c.licenses?.length) {
    violations.push(`${label(c)}: no license declared`)
    continue
  }
  for (const entry of c.licenses) {
    if (entry.license?.id) {
      histogram[entry.license.id] = (histogram[entry.license.id] ?? 0) + 1
      if (!ALLOWED.has(entry.license.id)) violations.push(`${label(c)}: non-allowed license ${entry.license.id}`)
    } else if (entry.license?.name) {
      violations.push(`${label(c)}: non-SPDX license name "${entry.license.name}" (add an SPDX id upstream or allowlist it explicitly)`)
    } else if (entry.expression) {
      histogram[entry.expression] = (histogram[entry.expression] ?? 0) + 1
      const problem = checkExpression(entry.expression)
      if (problem) violations.push(`${label(c)}: ${problem}`)
    } else {
      violations.push(`${label(c)}: license entry without id, name or expression`)
    }
  }
}

if (violations.length) {
  console.error(`License check failed (${violations.length} violation(s)):`)
  for (const v of violations) console.error(`  - ${v}`)
  process.exit(1)
}
console.log(`License check OK: ${sbom.components.length} production components`)
console.log('Licenses:', Object.entries(histogram).sort().map(([k, v]) => `${k} x${v}`).join(', '))
