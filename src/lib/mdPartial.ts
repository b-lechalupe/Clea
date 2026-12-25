// What to show while an answer is still being written (port of the
// mockup's partial(), chat.html). An open code fence is closed for
// display only (open: true => the reader skips that last block's colors
// and copy button); a half-finished $$, \[ or inline formula waits
// instead of showing half.
export function partial(text: string): { text: string; open?: boolean } {
  const fences = (text.match(/^```/gm) || []).length
  if (fences % 2) return { text: text + '\n```', open: true }
  if ((text.match(/\$\$/g) || []).length % 2) return { text: text.slice(0, text.lastIndexOf('$$')) }
  const out = text.replace(/\\\[(?![\s\S]*\\\])[\s\S]*$/, '')
  const l = out.slice(out.lastIndexOf('\n') + 1)
  const k = l.replace(/\$[^$\s](?:[^$]*[^$\s])?\$/g, (s) => ' '.repeat(s.length)).search(/\$[^\s$][^$]*\\[^$]*$/)
  return { text: k < 0 ? out : out.slice(0, out.length - l.length + k) }
}
