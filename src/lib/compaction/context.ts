// Compaction gate + token counting.
//
// How much context a model has: probed off the /v1/models metadata, where
// vendor field names diverge. Most common first; the
// first finite number >= 2048 wins; no field at all (Ollama, vLLM, SGLang
// report nothing on the compat surface) = the 32k fallback, which assumes
// the gate passes and triggers compaction at 22k used — conservative, so
// compaction stays ahead of the wall on servers that report nothing.
//
// The reserve is not fixed: it scales with the context, see
// contextReserve().

import { contentText, type ContentPart } from '../chat.ts'
import type { ModelInfo } from '../llm.ts'

const MIN_COMPACT_CONTEXT = 32_000 // below this: compaction is off
const UNKNOWN_CONTEXT = 32_000

const CONTEXT_FIELDS = [
  'context_length', // OpenRouter, Together, llama.cpp, LM Studio (newer)
  'max_context_length', // OpenAI
  'max_input_tokens', // Mammouth, OpenAI o-series
  'context_window', // Groq
  'max_tokens', // Mistral (max-completion misreads underestimate: gate stays off, the safe direction)
] as const

/** The model's context window in tokens (see the header for the probe). */
export function modelContextLength(model: ModelInfo | undefined): number {
  if (!model) return UNKNOWN_CONTEXT
  for (const field of CONTEXT_FIELDS) {
    const v = (model as Record<string, unknown>)[field]
    if (typeof v === 'number' && Number.isFinite(v) && v >= 2048) return Math.floor(v)
  }
  return UNKNOWN_CONTEXT
}

/**
 * Rough token estimate: chars/4 + 4 per message (role/JSON overhead).
 * Only used for the small deltas the endpoint's own `usage` does not cover
 * (the fresh answer of the turn that just ended) and as the fallback for
 * endpoints that never report usage.
 */
export function estimateTokens(messages: { content: string | ContentPart[] }[]): number {
  let chars = 0
  // An image part carries no text: its data URL is not a token estimate.
  for (const m of messages) chars += contentText(m.content).length + 4
  return Math.ceil(chars / 4)
}

/**
 * How much context to keep free — the larger of 10k and a quarter
 * of the window. A fixed 10k did not hold a whole next turn (a long answer
 * plus its reasoning) on a big window, so one chapter overflowed before any
 * compaction could run.
 */
export function contextReserve(maxContext: number): number {
  return Math.max(10_000, Math.floor(maxContext / 4))
}

/**
 * The trigger decision: compaction is due when the model's
 * context is at least 32k AND at most contextReserve(maxContext) tokens
 * remain.
 */
export function compactionDue(maxContext: number, usedTokens: number): boolean {
  return maxContext >= MIN_COMPACT_CONTEXT && maxContext - usedTokens <= contextReserve(maxContext)
}
