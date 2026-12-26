# Agent conventions

Conventions and process only. Project behaviour lives in the code and in
`README.md`; `.github/workflows/ci.yml` is the source of truth for checks.
Do not duplicate specifications here — they go stale.

## Checks

Node 26. Run the CI steps that cover the change, in CI order:
`npm ci`, `licenses:check`, `vue-tsc --noEmit`, `test:unit`, `test:e2e`
(Playwright Chromium). A comment-only change still gets `vue-tsc` if any
`.ts`/`.vue` file was touched.

**Always run the full test suite — `licenses:check`, `vue-tsc --noEmit`,
`test:unit`, `test:e2e` included — before making a report.**
Targeted runs (a single spec, `-g` filters) are for iterating;
they do not prove the suite passes: a broken import in any one spec
aborts the whole `test:e2e` run at load time, invisible to targeted runs.

## Commit discipline

**Commit step by step: one logical deliverable per commit** — an audit
fix, a feature slice, a docs decision, a build fix — in dependency
order. Keep messages brief, prefixed by the kind of change:

- `[ADD]` — new feature
- `[FIX]` — bugfix
- `[SEC]` — security correction
- `[IMP]` — improvement to an existing feature, or refactor
- `[DEL]` — removed feature or code

The prefix is open to discussion: use the closest fit, and raise it
when a change does not fit any of them. Never leave a finished, tested
deliverable uncommitted, and never mix two deliverables in one commit.
When a working tree already carries uncommitted edits that are not part
of the change, commit them first (as their own commit) instead of
sweeping them in.
