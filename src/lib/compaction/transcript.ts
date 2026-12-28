// Compaction transcript + boundary — pure logic, no I/O.
//
// The wire history of a compacted conversation is:
//   system -> user(checkpoint) -> turns from the boundary on, verbatim
// where the boundary is the second most recent user turn. The compressed
// region (everything strictly before it) becomes the transcript sent to
// the compressor. All of that is derived from the stored turns plus two
// persisted fields (checkpoint + anchor mid), so the serialized prefix is
// a pure function of the stored rows — sticky, cache-stable.

import { contentText, type ChatMessage, type HistoryTurn } from '../chat.ts'

/** Tool call arguments and tool results over this many chars are clipped
 *  to the first/last CLIP_KEEP chars each (1000 / 500 / 500).
 *  User and assistant content is NEVER clipped — that is the material the
 *  checkpoint must preserve. Reasoning never enters the transcript at all. */
const CLIP_AT = 1000
const CLIP_KEEP = 500

/** Explicit truncation: first 500 + last 500, marked. */
export function clipMiddle(text: string): string {
  if (text.length <= CLIP_AT) return text
  return (
    text.slice(0, CLIP_KEEP) +
    `\n…[truncated, ${text.length} chars total]…\n` +
    text.slice(-CLIP_KEEP)
  )
}

/**
 * Index of the boundary: the second most recent user turn. Null when the
 * conversation has fewer than two user turns — compressing the only user
 * turn would replace the live question with a summary, so we skip.
 */
export function compactionBoundary(turns: HistoryTurn[]): number | null {
  let last = -1
  let secondLast = -1
  turns.forEach((m, i) => {
    if (m.role === 'user') {
      secondLast = last
      last = i
    }
  })
  return secondLast === -1 ? null : secondLast
}

/** One transcript line for a tool round-trip message, or null.
 *  Trace assistant turns may carry a short text AND tool_calls: the text
 *  becomes an [ASSISTANT] line, the calls [TOOL_CALL] lines. */
function toolTraceLines(msg: ChatMessage, out: string[]): void {
  if (msg.role === 'assistant') {
    const text = contentText(msg.content)
    if (text.trim()) out.push(`[ASSISTANT] ${text}`)
    for (const call of msg.tool_calls ?? []) {
      out.push(`[TOOL_CALL] ${call.function.name} ${clipMiddle(call.function.arguments)}`)
    }
  } else if (msg.role === 'tool') {
    out.push(`[TOOL_RESULT] ${clipMiddle(contentText(msg.content))}`)
  }
}

/**
 * Build the compressor's user turn:
 *   <transcript>
 *   [CHECKPOINT] …        (an older checkpoint rides first: the prompt
 *                          carries it forward, so nothing erodes across
 *                          successive compressions)
 *   [USER] … / [ASSISTANT] … / [TOOL_CALL] … / [TOOL_RESULT] …
 *   </transcript>
 *   Write the checkpoint
 */
export function buildTranscript(turns: HistoryTurn[], previousCheckpoint?: string): string {
  const lines: string[] = []
  if (previousCheckpoint?.trim()) lines.push(`[CHECKPOINT] ${previousCheckpoint.trim()}`)
  for (const m of turns) {
    for (const t of m.toolTrace ?? []) toolTraceLines(t, lines)
    lines.push(`[${m.role === 'user' ? 'USER' : 'ASSISTANT'}] ${m.content}`)
  }
  return `<transcript>\n${lines.join('\n\n')}\n</transcript>\nWrite the checkpoint`
}
