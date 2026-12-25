// CSV parsing for code-block previews (the mockup's parseCsv):
// separator guessed among; tab, on the first line, double quotes
// respected ("a ""b"" c" -> a "b" c). No dependency: the input is a
// closed code block, not a file.
export function parseCsv(t: string): string[][] {
  const first = t.split('\n')[0]
  const sep = [';', '\t', ',']
    .map((s) => [s, (first.match(new RegExp(s === '\t' ? '\\t' : s, 'g')) ?? []).length] as const)
    .sort((a, b) => b[1] - a[1])[0][0]
  const rows: string[][] = [[]]
  let cell = ''
  let q = false
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    if (q) {
      if (c === '"') {
        if (t[i + 1] === '"') {
          cell += '"'
          i++
        } else q = false
      } else cell += c
    } else if (c === '"' && !cell) q = true
    else if (c === sep) {
      rows[rows.length - 1].push(cell)
      cell = ''
    } else if (c === '\n') {
      rows[rows.length - 1].push(cell.replace(/\r$/, ''))
      cell = ''
      rows.push([])
    } else cell += c
  }
  rows[rows.length - 1].push(cell.replace(/\r$/, ''))
  return rows.filter((r) => r.some((x) => x.trim()))
}
