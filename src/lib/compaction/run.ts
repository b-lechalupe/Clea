// The compressor request: a SEPARATE context — the
// conversation's own model, but a different system prompt (the
// compression module's — see prompt.ts), one user turn (the
// transcript), no tools.
import { streamChat } from '../chat.ts'
import { COMPRESSOR_PROMPT } from './prompt.ts'

/**
 * Ask the compressor for the checkpoint. Resolves with the checkpoint
 * text (empty answer = error: an empty checkpoint would erase context for
 * nothing). No deadline: local-model prefill can take a long time, and
 * the endpoint's own network/HTTP errors are the real failure signal.
 */
export async function runCompressor(opts: {
  base: string
  apiKey: string
  model: string
  transcript: string
  targetTokens: number
}): Promise<string> {
  const ac = new AbortController() // no deadline — local-model prefill is slow
  // {{TARGET_TOKENS}}: the budget the prompt is told to stay under.
  const system = COMPRESSOR_PROMPT.replace('{{TARGET_TOKENS}}', String(opts.targetTokens))
  const { text } = await streamChat({
    base: opts.base,
    apiKey: opts.apiKey,
    model: opts.model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: opts.transcript },
    ],
    signal: ac.signal,
    onDelta: () => {}, // we read the returned full text
  })
  const checkpoint = text.trim()
  if (!checkpoint) throw new Error('the compressor returned an empty checkpoint')
  return checkpoint
}
