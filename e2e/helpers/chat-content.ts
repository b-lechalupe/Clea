// Answers for the chat screen tests (e2e/mockups/chat.html).
// RICH is the mockup's own demo answer, verbatim, so the
// app and the mockup can be compared side by side. READER packs every
// static case of the Markdown reader into one answer.
// No import from the app: the specs load this file with Node.

export const QUESTION = 'What loan term for €12,000 of equipment at 3.6%?'

export const RICH = `The annuity of a fixed-rate loan is calculated as follows:

$$
a = C \\cdot \\frac{t}{1 - (1 + t)^{-n}}
$$

where $C$ is the capital, $t$ the rate per period and $n$ the number of payments. For €12,000 over 36 months at 3.6% per year, $t = \\frac{0.036}{12} = 0.003$, about **€352 per month**.

\`\`\`python
def annuity(capital: float, annual_rate: float, months: int) -> float:
    t = annual_rate / 12
    if t == 0:  # interest-free loan
        return capital / months
    return capital * t / (1 - (1 + t) ** -months)

print(round(annuity(12_000, 0.036, 36), 2))
\`\`\`

| Term | Monthly payment | Loan cost |
|---|---|---|
| 24 months | €519 | €455 |
| 36 months | €352 | €678 |
| 48 months | €269 | €903 |

According to the wiki, the studio's cap is €400 per month: **36 months** works.`

export const READER = `## Section title

A paragraph with \`some code\`, a [link](https://example.com) and the inline formula $C$.

$$
a = C \\cdot \\frac{t}{1 - (1 + t)^{-n}}
$$

Price: $5 and $10 in total.

Broken formula: $\\frac{a}$ end.

- [x] Cost it
- [ ] Approve

> A quote.

| Term | Monthly payment |
|---|---|
| 24 months | €519 |

\`\`\`python
def annuity(capital, months):
    return capital / months
\`\`\`

\`\`\`
no language
\`\`\`

<button>trap</button>

<svg width="999" height="999"><rect width="999" height="999"/></svg>`

/** The mockup's "Blocks with preview" answer, verbatim: svg, csv, html, markdown. */
export const PREV = `A diagram:

\`\`\`svg
<svg viewBox="0 0 420 170" font-family="sans-serif" font-size="15">
  <rect x="20" y="20" width="300" height="34" rx="6" fill="#B55835"/>
  <rect x="20" y="68" width="180" height="34" rx="6" fill="#4E7D4E"/>
  <rect x="20" y="116" width="90" height="34" rx="6" fill="#5D5C55"/>
  <text x="330" y="42">Equipment</text><text x="210" y="90">Software</text><text x="120" y="138">Misc</text>
</svg>
\`\`\`

The numbers:

\`\`\`csv
Item;Amount;Due
Equipment;€12,000;December
Software;€7,200;January
"Misc ; contingency";€3,600;March
\`\`\`

A page:

\`\`\`html
<style>
  h1 { color: #B55835; font-family: Georgia, serif; }
  .card { padding: 16px; border-radius: 12px; background: #F4F3EE; }
</style>
<h1>Studio budget</h1>
<div class="card">Planned total: <strong>€22,800</strong></div>
\`\`\`

And a note:

\`\`\`markdown
## To do
- [x] Cost it
- [ ] Approve with $n = 36$ months
\`\`\``
