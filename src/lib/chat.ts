// Chat streaming client for the OpenAI-compatible endpoint.
//
// Two functions:
//  - streamChat(): POST /v1/chat/completions with stream:true, parses the
//    SSE stream and calls onDelta() for each content chunk. Returns the
//    full assembled text. Supports AbortSignal (the "stop" button).
//  - generateTitle(): one short non-streamed call that turns the first
//    question + answer into a conversation title.
//
// vendor extensions are ignored for REQUESTS: we only send the
// fields the OpenAI spec guarantees, plus `reasoning_content` on
// assistant history messages (llama.cpp / DeepSeek thinking models
// expect their own reasoning sent back — see ChatMessage).

// The explicit .ts extensions are what lets node's runner load this file
// directly (tests/tools.test.ts) — Vite and vue-tsc are fine with them.
import { tf } from './i18n.ts'
import { toolActivity, type ToolCall, type ToolDefinition } from './tools.ts'

/** One part of a multimodal user turn on the wire: plain text, or an
 *  image as a data URL. Only user turns ever carry an array. */
export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

/** The text of a wire content: the string itself, or the concatenation of
 *  the text parts of an array (an image part carries no text). */
export function contentText(content: string | ContentPart[]): string {
  return typeof content === 'string' ? content : content.map((p) => (p.type === 'text' ? p.text : '')).join('')
}

/** One message in OpenAI chat format (the wire shape). */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ContentPart[]
  /**
   * Assistant history only: the model's own reasoning from that turn,
   * re-sent as `reasoning_content` (the llama.cpp / DeepSeek field name,
   * the same one we read in the stream). Some thinking models behave
   * erratically — or refuse to continue thinking — when it is missing.
   * Left undefined otherwise so JSON.stringify drops it entirely.
   */
  reasoning_content?: string
  /** Assistant turn that called tools (OpenAI wire shape). */
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  /** Tool result: the call it answers (role 'tool'). */
  tool_call_id?: string
}

/** A conversation turn as the chat store keeps it: an assistant turn that
 *  ran tools also carries the round-trip it produced. */
export interface HistoryTurn {
  role: 'user' | 'assistant'
  content: string
  /** the user turn's image attachments — data URLs, re-sent verbatim in
   *  every later request. User turns only; assistant turns ignore them. */
  images?: string[]
  reasoning?: string
  toolTrace?: ChatMessage[]
  /** A failed request. Not part of the model's context. */
  error?: string
  /** the user stopped the turn (persisted on the row ) —
   *  with no text it keeps the history exactly as clean as a failure
   *  does. */
  stopped?: boolean
  /** the persisted creation time. Serialization only — used to render
   *  the sticky date mark on user turns, never stored or shown. */
  createdAt?: number
}

/** device-local `[YYYY-MM-DD HH:MM]` (24 h) stamp for a user turn. */
function dateMark(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * rebuild the wire history from the stored turns. An assistant turn
 * that ran tools is replayed exactly as the model saw it: the call, the
 * results, then the answer — so a reload, a new device or turn 20 all get
 * the same context as turn 1.
 *
 * `replayTools` is the guard: an endpoint that was not given any `tools`
 * in this request must not receive `tool` messages (it answers 400). The
 * trace stays in the database; it is simply not sent.
 */
export function toWireHistory(turns: HistoryTurn[], replayTools: boolean): ChatMessage[] {
  // The local calendar day of the last rendered mark (null = none yet).
  let lastMark: string | null = null
  return turns
    // An error placeholder is not something the model said — EXCEPT
    // when it carried text (a stopped/failed reply): that text IS persisted,
    // so the history must keep it (dropping it made the model's context
    // depend on whether you reloaded).
    .filter((m) => {
      // A failed turn that STILL ran tools keeps its trace:
      // the side effects are real and the model must see them on retry —
      // even though the turn has no text of its own. A stop with no
      // text is the same as a failure — out of the history.
      return (
        (m.error === undefined && !(m.stopped && m.content === '')) ||
        m.content !== '' ||
        (replayTools && (m.toolTrace?.length ?? 0) > 0)
      )
    })
    .flatMap((m) => {
      const trace = replayTools ? m.toolTrace ?? [] : []
      // Assistant turns never carry images on the wire — only user turns do.
      const images = m.role === 'user' ? m.images ?? [] : []
      if (m.content === '' && images.length === 0) return trace // nothing was said — the history ends at the tool results
      let content = m.content
      // Sticky date marks, rendered here and NOWHERE else. The prefix is
      // a pure function of the stored rows, so once a mark appears it
      // appears in every later request (prompt-cache law): the first user
      // turn is always stamped; afterwards only a calendar-day flip stamps.
      if (m.role === 'user' && m.createdAt !== undefined && content !== '') {
        const day = dateMark(m.createdAt).slice(0, 10) // YYYY-MM-DD
        if (lastMark === null || day !== lastMark) {
          content = `[${dateMark(m.createdAt)}] ${content}`
          lastMark = day
        }
      }
      // A user turn WITH images goes on the wire as a content-part array:
      // the (date-stamped) text first — omitted entirely when empty — then
      // one image_url per data URL, verbatim, in order.
      if (images.length > 0) {
        const parts: ContentPart[] = content !== '' ? [{ type: 'text', text: content }] : []
        for (const url of images) parts.push({ type: 'image_url', image_url: { url } })
        return [...trace, { role: m.role, content: parts }]
      }
      return [
        ...trace,
        {
          role: m.role,
          content,
          // Assistant turns carry their own reasoning back (llama.cpp /
          // DeepSeek thinking models expect it in the history).
          ...(m.role === 'assistant' && m.reasoning ? { reasoning_content: m.reasoning } : {}),
        },
      ]
    })
}

/** An SVG attachment is NOT an image_url: the model receives it as a
 *  plain text turn — the file name, then the source in a fenced ```svg
 *  block — sent BEFORE the main message. */
export function svgMessageText(name: string, svg: string): string {
  return `${name}\n\`\`\`svg\n${svg.trim()}\n\`\`\``
}

interface StreamChatOptions {
  base: string
  apiKey: string
  model: string
  messages: ChatMessage[]
  signal: AbortSignal
  onDelta: (chunk: string) => void
  /**
   * Reasoning ("thinking") tokens, when the endpoint emits them. Vendor
   * field names differ and BOTH are honored:
   *   delta.reasoning          — OpenAI o-series
   *   delta.reasoning_content  — DeepSeek, llama.cpp thinking models
   * Endpoints that don't think simply never call it.
   */
  onReasoning?: (chunk: string) => void
  /** Omitted entirely when empty, so endpoints that do not know `tools`
   *  see exactly the payload they saw before. */
  tools?: ToolDefinition[]
}

/** What one stream produced: the text, plus the tool calls it asked for,
 *  and — when the endpoint reports it — the usage of the LAST round
 *  (`prompt_tokens` is the model's own count of exactly the history
 *  we sent; the app keeps it per conversation as `lastUsage`). */
export interface StreamResult {
  text: string
  toolCalls: ToolCall[]
  usage?: { prompt: number; completion: number }
}

/** hTTP failure, with the status and body the caller can act on (*  only a 400/422 whose body names the tools field means the endpoint
 *  doesn't know `tools`). */
export class HttpError extends Error {
  // A plain field, not a parameter property: Node's type stripping
  // (unit tests run on it directly) rejects non-erasable syntax.
  readonly status: number
  readonly body: string
  constructor(status: number, detail: string) {
    super(`server answered ${status} ${detail.slice(0, 200)}`)
    this.status = status
    this.body = detail
  }
}

/**
 * Demote (retry the turn without `tools`) ONLY when the endpoint
 * clearly rejects the tools field itself: round 0 (no tool has run yet),
 * 400/422, and the body names the field in field shape. Anything else —
 * 401 bad key, 404 unknown model, 413, a context overflow (which may
 * mention "functions"), or a 4xx body that merely echoes the request —
 * is a real error the user must see, not a reason to strip the tools
 * silently.
 */
export function shouldDemoteTools(err: unknown, round: number): boolean {
  if (
    !(err instanceof HttpError) ||
    round !== 0 ||
    (err.status !== 400 && err.status !== 422)
  )
    return false
  // Context/token-limit bodies never mean "no tools" — even when they
  // count the tool definitions as "functions" (OpenAI overflow bodies).
  if (/context|maximum.*tokens|too many tokens/i.test(err.body)) return false
  // Field-shaped rejections of the tools feature only.
  const patterns = [
    /["']tools["'](?!\s*:)/, // quoted field name — but not a JSON key ("tools": in an echoed request)
    /"param"\s*:\s*"tools"/, // {"param":"tools"}
    /"loc"\s*:\s*\[[^\]]*"tools"\]/, // fastapi loc path ending in "tools"
    /argument supplied: tools/i, // OpenAI "Unrecognized request argument supplied: tools"
    /tools is not supported/i,
    /(unsupported|unknown) parameter[^\n]{0,30}\btools\b/i, // "unsupported parameter: tools" (unquoted, e.g. e2e stub)
    /unknown (field|parameter)[^\n]{0,40}\btools\b/i,
    /tool_choice/,
    /function calling is not supported/i,
  ]
  return patterns.some((re) => re.test(err.body))
}

/** URL of the chat completions endpoint (handles a trailing /v1). */
function chatCompletionsUrl(base: string): string {
  const hasV1 = /\/v1\/?$/.test(base)
  return (hasV1 ? base : base + '/v1') + '/chat/completions'
}

function authHeaders(apiKey: string): Record<string, string> {
  const key = apiKey.trim()
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) h.Authorization = `Bearer ${key}`
  return h
}

/**
 * Stream a chat completion. Resolves with the full assistant text once
 * the stream ends (or with the partial text if aborted — see caller).
 * Throws Error on HTTP/network failure (message is user-readable).
 */
export async function streamChat(opts: StreamChatOptions): Promise<StreamResult> {
  let response: Response
  // stream_options.include_usage: the final SSE chunk carries `usage`
  // (prompt/completion tokens, the model's own tokenizer). Endpoints that
  // don't know the field ignore it or simply never send usage — the
  // caller falls back to a local estimate.
  const payload: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  // Wire shape: OpenAI/llama.cpp expect { type: "function", function: {...} }.
  if (opts.tools?.length) payload.tools = opts.tools.map((t) => ({ type: 'function', function: t }))
  try {
    response = await fetch(chatCompletionsUrl(opts.base), {
      method: 'POST',
      headers: authHeaders(opts.apiKey),
      body: JSON.stringify(payload),
      signal: opts.signal,
    })
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err // stop button: not an error
    // The browser's wording ("Failed to fetch") is useless here: name the
    // endpoint the user typed, since a wrong port is the usual cause.
    // `name` marks the fetch-level failure so the store can show the
    // "server not responding" block (not "refused").
    const net = new Error(tf('error.fetch', { url: opts.base }))
    net.name = 'NetworkError'
    throw net
  }

  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '')
    throw new HttpError(response.status, detail)
  }

  // --- SSE parsing -----------------------------------------------------------
  // The stream is a sequence of lines "data: <json>" ending with
  // "data: [DONE]". TCP chunks do NOT align with lines, so we keep a
  // buffer and only process complete lines.
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let full = ''
  let usage: StreamResult['usage']
  // tool_calls deltas are split across chunks and keyed by index: the id
  // and name usually arrive first, the arguments in pieces afterwards.
  const toolCalls: ToolCall[] = []
  // Some endpoints omit the tool call id; give those a generated one
  // so strict servers don't reject the next round. Server ids stay as is.
  const finish = () => {
    // getRandomValues, not randomUUID: the latter only exists in secure
    // contexts, and a self-hosted Clea may be served over plain http.
    const rand = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('')
    for (const c of toolCalls) if (!c.id) c.id = `call_${rand()}`
    return { text: full, toolCalls, usage }
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '')
      buffer = buffer.slice(newline + 1)

      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') return finish()

      // Some servers send keep-alives or partial payloads: ignore lines
      // that are not valid JSON objects.
      let json: any = null
      try {
        json = JSON.parse(data)
      } catch {
        /* ignore non-JSON data lines */
      }
      if (json) {
        const serverError = json.error
        if (serverError) {
          const msg = typeof serverError === 'string'
            ? serverError
            : serverError && typeof serverError.message === 'string'
              ? serverError.message
              : 'the model stream failed'
          throw new Error(msg)
        }
        // Usage arrives in a final chunk whose `choices` is empty.
        if (typeof json.usage?.prompt_tokens === 'number') {
          usage = { prompt: json.usage.prompt_tokens, completion: json.usage.completion_tokens ?? 0 }
        }
        const choice = json.choices?.[0]
        const piece = choice?.delta?.content ?? choice?.message?.content ?? ''
        if (piece) {
          full += piece
          opts.onDelta(piece)
        }
        // Reasoning tokens (see onReasoning in StreamChatOptions).
        const thought = choice?.delta?.reasoning ?? choice?.delta?.reasoning_content ?? ''
        if (thought) opts.onReasoning?.(thought)
        for (const call of choice?.delta?.tool_calls ?? []) {
          const i = call.index ?? toolCalls.length
          const slot = (toolCalls[i] ??= { id: '', name: '', arguments: '' }) // `??=`: a new index means a new call
          if (call.id) slot.id = call.id
          if (call.function?.name) slot.name += call.function.name
          if (call.function?.arguments) slot.arguments += call.function.arguments
        }
      }
    }
  }
  return finish() // stream ended without [DONE]: return what we have
}

/**
 * stream, run the tool calls the model asks for, feed the results back
 * as `tool` messages, stream again — until the model stops calling (no
 * round bound, on purpose: a looping model is stopped by the user with
 * Stop). The caller's onDelta/onReasoning keep firing across
 * rounds, so the UI sees ONE answer, not one message per round.
 */
export async function streamChatWithTools(
  opts: StreamChatOptions & { tools: ToolDefinition[]; onRound?: (round: number) => void },
  execute: (call: ToolCall) => Promise<string>,
  onActivity: (label: string, call: ToolCall) => void,
): Promise<{ text: string; trace: ChatMessage[]; usage?: { prompt: number; completion: number } }> {
  const messages = [...opts.messages]
  // Everything the round-trips put on the wire, in wire order — the caller
  // stores it with the answer so the turn can be replayed verbatim.
  const trace: ChatMessage[] = []
  try {
    for (let round = 0; ; round++) {
      opts.onRound?.(round) // The caller must know which round a failure hit
      // Per-round reasoning, so a thinking model's trace message carries its
      // own thinking back, exactly like a plain turn does.
      let reasoning = ''
      let usage: StreamResult['usage']
      const last = await streamChat({
        ...opts,
        messages,
        tools: opts.tools,
        onReasoning: (chunk) => {
          reasoning += chunk
          opts.onReasoning?.(chunk)
        },
      })
      usage = last.usage
      if (!last.toolCalls.length) return { text: last.text, trace, usage }
      const turn: ChatMessage = {
        role: 'assistant',
        content: last.text,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        tool_calls: last.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.arguments } })),
      }
      trace.push(turn)
      messages.push(turn)
      for (const call of last.toolCalls) {
        // The turn may have been stopped while an earlier call ran
        // (Stop, or a project switch aborting the stream): the remaining
        // calls must not run anyway, and an AbortError ends the turn the
        // same way an aborted fetch does.
        if (opts.signal.aborted) throw new DOMException('Aborted', 'AbortError')
        onActivity(toolActivity(call.name), call)
        const result: ChatMessage = { role: 'tool', tool_call_id: call.id, content: await execute(call) }
        trace.push(result)
        messages.push(result)
      }
    }
  } catch (err) {
    // A failure in round ≥ 1 must not kill the rounds that
    // already ran — their side effects are real. Attach the partial trace
    // to the error so the caller persists it with the failed turn and the
    // next turn replays it (a retry must not run wiki_create twice).
    if (trace.length && err != null && typeof err === 'object') (err as { trace?: ChatMessage[] }).trace = trace
    throw err
  }
}

/**
 * generate a short conversation title from the first exchange.
 * Throws on failure; the caller falls back to the truncated question.
 */
export async function generateTitle(
  base: string,
  apiKey: string,
  model: string,
  question: string,
  answer: string,
): Promise<string> {
  // Stream — and IGNORE the reasoning deltas: a thinking model burns any
  // max_tokens budget on thinking BEFORE the title, so a non-streamed call
  // can come back empty. Streamed, the title arrives as content however
  // long the thinking takes, and there is no budget to fit.
  //
  // Nobody can abort this call (it runs after the main stream finished), so
  // it carries its own deadline: a hung endpoint must not leave the
  // conversation titleless forever. The input is capped too — a title needs
  // the first exchange, not the whole conversation.
  const ac = new AbortController()
  const deadline = setTimeout(() => ac.abort(), 15_000)
  let raw = ''
  try {
    raw = (await streamChat({
      base,
      apiKey,
      model,
      signal: ac.signal,
      messages: [
        {
          role: 'system',
          content:
            'You generate very short conversation titles (at most 6 words). ' +
            'Reply with the title only: no quotes, no trailing punctuation, ' +
            'in the same language as the conversation.',
        },
        { role: 'user', content: `Question: ${question.slice(0, 200)}\nAnswer: ${answer.slice(0, 500)}` },
      ],
      onDelta: () => {}, // we read the returned full text
    })).text
  } finally {
    clearTimeout(deadline)
  }
  // Small models answer with markup or a table. Keep the first line,
  // drop Markdown, collapse whitespace. If nothing readable is left, the
  // caller falls back to the truncated question.
  const title = raw.split('\n')[0]
    .replace(/[|#*`>_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/\.+$/, '')
    .slice(0, 60)
  if (!title) throw new Error('model returned no usable title')
  return title
}
