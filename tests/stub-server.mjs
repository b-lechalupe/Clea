// Stub OpenAI-compatible endpoint for e2e tests.
//
// Implements just enough of the API for the tests:
//   GET  /v1/models             -> fixed list of 2 models
//   POST /v1/chat/completions   -> two behaviors:
//        - stream:true  -> SSE stream of a canned reply in ~5 chunks.
//                          title-generation prompts — the app now
//                          streams those too — answer "Stub Title".
//        - stream:false -> a one-word "title" reply (legacy path)
//   pOST /v1/embeddings        -> deterministic 3-d vectors
//
// The streamed reply echoes the last user message so tests can assert on
// real round-trips. Chunk delay is env-tunable (STREAM_DELAY_MS) so the
// "stop" button can be tested against a slow stream.
//
// tOOLS=1 exercises the tool round-trip: a request that carries a
// `tools` array answers with a tool call for its first tool (name and
// arguments split across two chunks, so the app's per-index accumulation is
// tested), and once a `tool` result is in the history it answers normally,
// echoing that result. TOOL_LOOPS=1 never stops calling tools, which tests
// the app's round bound.
//
// rEJECT_TOOLS=1: any request carrying a non-empty `tools` array
// answers 400 — the endpoint does not know the field.
//
// REASONING=1 makes the streamed reply start with reasoning tokens
// (delta.reasoning, the OpenAI o-series field) so the app's "thinking"
// indicator and disclosure can be exercised.
//
// compaction ():
//   PROMPT_TOKENS_BASE=n makes the streamed `usage.prompt_tokens` start at
//   n (plus the real message count) — a deterministic "this conversation
//   already consumed n tokens of context" so the app's trigger can be
//   exercised with a short scripted conversation.
//   CONTEXT_LENGTH=n attaches `context_length` to the listed models (the
//   app probes it for the 32k compaction gate).
//   The compressor request (system prompt starting with "You are a
//   context-compression module") answers a fixed checkpoint text;
//   FAIL_COMPRESSION=n makes the next n of them answer 500 (the app's
//   3-attempt budget and its Skip/Retry modal). COMPRESS_HANG=1 never
//   answers them (the "compressing" line stays on screen).
//   COMPRESS_HANG_AFTER=n answers the first n compressor requests, then
//   never answers (a LATER compression stays running).
//   GET /last returns the body of the last NON-compressor chat request —
//   tests assert what the app actually put on the wire. LAST_SKIP_TITLE=1
//   leaves the title request out.
//
// TOOL_SEQUENCE='[{"name":"wiki_search","args":{"query":"x"}},…]' (with
// TOOLS=1) plays those calls one round each, then answers normally.
//
// REPLY_TEXT=… streams exactly that text as the answer; REPLY_HANG=1
// leaves the stream open after it (the answer stays "being written");
// WAIT_FIRST=1 never answers a chat request at all (no first word).
//
// GET /search?q=…&format=json plays a self-hosted SearXNG:
// canned results, one with a javascript: address the app must never turn
// into a link. SEARCH_STATUS=n answers n instead (e.g. 403, JSON off).
// SEARCH_KEY=k: only `Authorization: Bearer k` is served, others get 401.
// GET /last-search returns { auth, q, format } of the last /search request.
//
// Usage: node tests/stub-server.mjs  (listens on PORT, default 8765)

import http from 'node:http'

const port = Number(process.env.PORT ?? 8765)
const host = process.env.HOST ?? '127.0.0.1'
const streamDelayMs = Number(process.env.STREAM_DELAY_MS ?? 15)
// MODELS_DELAY_MS / MODELS_IDS: a slow or different model list, for the
// the stale-response test (a /models answer that must not win the race).
const modelsDelayMs = Number(process.env.MODELS_DELAY_MS ?? 0)
const emitsReasoning = process.env.REASONING === '1'
const titleEcho = process.env.TITLE_ECHO === '1'
const titleHang = process.env.TITLE_HANG === '1'
// TITLE_MARKDOWN=1: the title request answers with raw Markdown/tables,
// the case the title test has to clean up.
const titleMarkdown = process.env.TITLE_MARKDOWN === '1'
// FAIL_FIRST=n: the next n chat requests answer 500 (the failed-request
// request, then a successful retry).
let failuresLeft = Number(process.env.FAIL_FIRST ?? 0)
// FAIL_STREAMS=n: the NEXT n streamed replies are cut off after 8 chars
// (the connection dies mid-stream) — tests a failed reply that DID
// stream partial text. A counter, so later turns in the same session
// behave normally.
let failStreams = Number(process.env.FAIL_STREAMS ?? 0)
// FAIL_AFTER_TOOL=n: the next n requests that already carry a `tool` result
// in the history (round ≥ 1) answer 500 — the partial-trace test uses a
// AFTER a tool round ran, so the partial trace must survive.
let failAfterTool = Number(process.env.FAIL_AFTER_TOOL ?? 0)
const withTools = process.env.TOOLS === '1'
const toolLoops = process.env.TOOL_LOOPS === '1'
// TOOL_CALLS=n: answer with a tool call at most n times, then behave
// normally even when `tools` ride along (a test needs ONE call, not one
// per request). Unset = unlimited, as before.
let toolCallsLeft = process.env.TOOL_CALLS ? Number(process.env.TOOL_CALLS) : Infinity
// TOOL_QUERY_MATCH=text: the canned call fires only when the last
// user message IS text — a stateless gate. Stateless on purpose: toolTurn
// runs twice per non-firing request (stream branch, then replyFor), so any
// per-request counter here double-decrements.
// See the header. Usage is reported on every streamed reply: the base
// (simulated earlier context) plus the real request content, chars/4.
const promptTokensBase = Number(process.env.PROMPT_TOKENS_BASE ?? 0)
const contextLength = process.env.CONTEXT_LENGTH ? Number(process.env.CONTEXT_LENGTH) : null
let failCompressions = Number(process.env.FAIL_COMPRESSION ?? 0)
let compressAnswered = 0 // COMPRESS_HANG_AFTER
const COMPRESSOR_PREFIX = 'You are a context-compression module'
const CHECKPOINT_TEXT = 'CHECKPOINT: the earlier conversation is summarized here.'
let lastChatBody = '' // raw JSON of the last non-compressor chat request
let lastSearch = {} // { auth, body } of the last POST /search
const SEARCH_RESULTS = [
  { title: 'Copper price — LME', url: 'https://www.lme.com/en/metals/non-ferrous/copper', snippet: 'Copper trades at $9,800 a tonne.', date: '2026-11-28' },
  { title: 'Copper on the rise', url: 'http://example.org/copper', snippet: 'A 3% rise over the week.' },
  { title: 'Trap', url: 'javascript:alert(1)', snippet: 'Not a link.' },
]

// Canned reasoning, streamed before the answer when REASONING=1. Long
// enough (and chunked small enough, ~80 chars) to overflow the 40vh box,
// so the reasoning tests can check the open box follows the stream.
const REASONING_TEXT = ('Let me think about this carefully, step by step. '
  + 'The user is asking something simple, so I will keep the reply short. '
  + 'Still, I should check the wording, the language and the context. ').repeat(10)

// Fixed model list: one "chat" model and one "embedding" model, so the
// settings gate and the model picker can exercise both paths.
const MODELS = [
  // The optional `name` field is what the model picker shows as a
  // friendly label (llama-swap / Ollama expose it too).
  { id: 'stub-chat-model', object: 'model', name: 'Stub Chat' },
  { id: 'stub-embed-model', object: 'model', name: 'Stub Embed' },
  // Llama-swap lists image generators in the same /v1/models. The
  // chat picker must not offer them.
  { id: 'stub-image-model', object: 'model', name: 'Stub Picture',
    architecture: { output_modalities: ['image'] } },
  // MANY_MODELS=n: n more chat models, so the picker shows its filter
  // (it does above 8 chat models).
  ...Array.from({ length: Number(process.env.MANY_MODELS ?? 0) }, (_, i) => ({ id: `stub-model-${i + 1}`, object: 'model' })),
  // VISION_MODELS=1: a vision model (architecture.input_modalities
  // includes 'image') and a text-only one, for the image-attachment
  // tests. Off by default: other specs count the listed models.
  ...(process.env.VISION_MODELS === '1'
    ? [
        { id: 'stub-vision-model', object: 'model', name: 'Stub Vision',
          architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
        { id: 'stub-text-model', object: 'model', name: 'Stub Text',
          architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
      ]
    : []),
]

function lastUserMessage(messages) {
  for (let i = (messages ?? []).length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      // Multipart content (image attachments): the text parts, joined.
      const content = Array.isArray(messages[i].content)
        ? messages[i].content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
        : (messages[i].content ?? '')
      // The app stamps the first user turn of a conversation with
      // `[YYYY-MM-DD HH:MM] ` on the wire — strip it so matchers compare
      // what the user actually typed.
      return content.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] /, '')
    }
  }
  return ''
}

/** Last assistant `reasoning_content` in the request history, if any. */
function lastReasoningInHistory(messages) {
  let found = ''
  for (const m of messages ?? []) {
    if (m.role === 'assistant' && m.reasoning_content) found = m.reasoning_content
  }
  return found
}

/** Last assistant content in the request history (echoed back so a test
 *  can prove WHICH history the app sent). */
function lastAssistantInHistory(messages) {
  for (let i = (messages ?? []).length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content) return m.content
  }
  return ''
}

/** Build the canned reply for a request body (JSON-parsed).
 *  With REASONING=1, echoes the app's re-sent reasoning back so the
 *  round-trip (the app sending reasoning_content in the history) can
 *  be asserted from the UI. */
/** Tool-call turn for a request: null = answer normally. */
function toolTurn(body) {
  if (!withTools) return null
  const msgs = body.messages ?? []
  // TOOL_SEQUENCE=[{name,args},…]: one call per round,
  // in order (round = number of tool results already in the history), then
  // a normal answer echoing the last result.
  if (process.env.TOOL_SEQUENCE && Array.isArray(body.tools) && body.tools.length && !lastUserMessage(msgs).startsWith('Question: ')) {
    const seq = JSON.parse(process.env.TOOL_SEQUENCE)
    const done = msgs.filter((m) => m.role === 'tool')
    if (done.length < seq.length) {
      const step = seq[done.length]
      return { call: { id: `call-${done.length + 1}`, name: step.name, arguments: JSON.stringify(step.args ?? {}) } }
    }
    return { said: done.length ? done[done.length - 1].content : '' }
  }
  const result = msgs.filter((m) => m.role === 'tool').pop()
  // TOOL_LOOPS=1: never stop calling, so the app's round bound is reached.
  if (result && !toolLoops) return { said: result.content }
  if (!Array.isArray(body.tools) || !body.tools.length) return null
  if (process.env.TOOL_QUERY_MATCH && lastUserMessage(msgs) !== process.env.TOOL_QUERY_MATCH) return null
  if (toolCallsLeft === 0) return null
  toolCallsLeft--
  // The app's real tools take different arguments; a canned
  // `query` would just fail validation on them. TOOL_NAME picks a specific
  // tool of the request (exercise conv_search, not tools[0]).
  // Wire shape is { type: "function", function: {...} } — a flat tool would
  // throw here and fail the test, so the shape is checked by the tests too.
  const forced = process.env.TOOL_NAME || null
  const first = (forced ? body.tools.find((t) => t.function.name === forced) : body.tools[0])?.function
  if (!first) return null
  const q0 = lastUserMessage(msgs)
  const args = first.name === 'project_prompt_update'
    ? { content: q0 }
    : first.name === 'wiki_create'
      ? { title: `Stub note: ${q0}`, content: `Stub note about ${q0}`, summary: 'stub note for tests' }
      : { query: q0 }
  return {
    call: {
      id: 'call-1',
      name: first.name,
      arguments: JSON.stringify(args),
    },
  }
}

function replyFor(body) {
  const q = lastUserMessage(body.messages)
  // Title prompt: the app sends "Question: …\nAnswer: …" and ignores
  // reasoning deltas — answer the fixed title so tests can assert on it.
  // TITLE_ECHO=1 answers with the question itself: a test can then prove
  // the title came from the RIGHT conversation, which a fixed
  // string cannot show.
  if (q.startsWith('Question: ')) {
    if (titleEcho) return q.slice(10, 30)
    if (titleMarkdown) return '# Lang | Typing |\n\n|---|---|\n| Python | dynamic |'
    return 'Stub Title'
  }
  // REPLY_TEXT: answer exactly this text (chat redesign, reader tests).
  if (process.env.REPLY_TEXT) return process.env.REPLY_TEXT
  const turn = toolTurn(body)
  if (turn?.said) return `The tool said: "${turn.said}"`
  const echoed = emitsReasoning ? lastReasoningInHistory(body.messages) : ''
  const echo = echoed ? ` [echo of your reasoning: "${echoed.trim().slice(0, 60)}…"]` : ''
  // A project system prompt that actually reached the endpoint is
  // echoed back, so a test can prove it was sent.
  const sys = (body.messages ?? []).find((m) => m.role === 'system')?.content ?? ''
  const sysEcho = sys ? ` [system: "${sys.slice(0, 30)}"]` : ''
  if (process.env.CODE_REPLY === '1') {
    return 'Here you go:\n\n```python\nprint("hello")\n```\n'
  }
  const prev = lastAssistantInHistory(body.messages)
  const prevEcho = prev ? ` [previous: "${prev.slice(-40)}"]` : ''
  return `Hello! You said: "${q}"${echo}${sysEcho}${prevEcho}`
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${port}`)

  // The app is served from :5173 and calls this stub cross-origin, so
  // CORS headers are mandatory for the browser to read responses.
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  // --- GET /v1/models ------------------------------------------------------
  if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
    const models = process.env.MODELS_IDS
      ? process.env.MODELS_IDS.split(',').map((id) => ({ id, object: 'model' }))
      : MODELS.map((m) => (contextLength ? { ...m, context_length: contextLength } : m))
    const send = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: models }))
    }
    if (modelsDelayMs > 0) setTimeout(send, modelsDelayMs)
    else send()
    return
  }

  // --- POST /v1/chat/completions -------------------------------------------
  if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      let body = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch {
        /* malformed body: answer 400 below */
      }

      // Remember what the app put on the wire (non-compressor only —
      // a compressor request landing last would hide the chat request the
      // test wants to assert on).
      const isCompressor = (body.messages ?? [])[0]?.content?.startsWith?.(COMPRESSOR_PREFIX) === true
      // LAST_SKIP_TITLE=1: not the title request (its user turn starts
      // with "Question: ") — sent right after a first answer, it would
      // hide the chat request.
      const skipLast = process.env.LAST_SKIP_TITLE === '1' && lastUserMessage(body.messages ?? []).startsWith('Question: ')
      if (!isCompressor && !skipLast) lastChatBody = Buffer.concat(chunks).toString('utf8')

      // The compressor — fixed checkpoint, or 500 while the failure
      // budget lasts (the app's bounded retries + Skip/Retry modal).
      if (isCompressor) {
        if (process.env.COMPRESS_HANG === '1') return
        if (process.env.COMPRESS_HANG_AFTER !== undefined) {
          if (compressAnswered >= Number(process.env.COMPRESS_HANG_AFTER)) return
          compressAnswered += 1
        }
        if (failCompressions > 0) {
          failCompressions -= 1
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'stub: compressor on fire' } }))
          return
        }
        // The app streams compressor requests, so answer SSE like any
        // other streamed reply.
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: CHECKPOINT_TEXT } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }

      if (process.env.REJECT_TOOLS === '1' && Array.isArray(body.tools) && body.tools.length) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'unsupported parameter: tools' } }))
        return
      }

      if (failAfterTool > 0 && (body.messages ?? []).some((m) => m.role === 'tool')) {
        failAfterTool -= 1
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'stub: boom in round 1' } }))
        return
      }

      // WAIT_FIRST=1: the chat request is never answered — not even the
      // headers — so the app is still waiting for the first word.
      if (process.env.WAIT_FIRST === '1' && !lastUserMessage(body.messages).startsWith('Question: ')) return
      if (failuresLeft > 0 && !lastUserMessage(body.messages).startsWith('Question: ')) {
        failuresLeft -= 1
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'stub: the model exploded' } }))
        return
      }

      if (body.stream) {
        // --- SSE streaming reply, in a few delayed chunks ---
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        })
        const send = (delta) =>
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`)
        // Optional reasoning prefix (REASONING=1): the app must show its
        // "thinking" indicator while these arrive, before any content.
        if (emitsReasoning) {
          const rsize = 200
          for (let i = 0; i < REASONING_TEXT.length; i += rsize) {
            send({ reasoning: REASONING_TEXT.slice(i, i + rsize) })
            await sleep(streamDelayMs)
          }
        }
        // TITLE_HANG=1: a title request is never answered — the test that
        // needs it proves the app's own deadline aborts it and falls back to
        // the truncated question.
        if (titleHang && lastUserMessage(body.messages).startsWith('Question: ')) return
        const turn = toolTurn(body)
        if (turn?.call) {
          // Split the call across chunks the way real servers do: id + name
          // first, the arguments JSON afterwards.
          send({ role: 'assistant', tool_calls: [{ index: 0, id: turn.call.id, type: 'function', function: { name: turn.call.name } }] })
          await sleep(streamDelayMs)
          send({ tool_calls: [{ index: 0, function: { arguments: turn.call.arguments } }] })
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        const full = replyFor(body)
        // Split into ~5 chunks of roughly equal size.
        const size = Math.max(1, Math.ceil(full.length / 5))
        for (let i = 0; i < full.length; i += size) {
          send({ content: full.slice(i, i + size) })
          await sleep(streamDelayMs)
          // destroy WITH an error = an RST, not a clean EOF: the client
          // sees a mid-stream failure, not a (partial) normal completion.
          if (failStreams > 0 && i + size >= 2 * size) {
            failStreams--
            // Give the already-written chunks time to reach the client
            // before the RST, so the failure is genuinely MID-stream.
            await sleep(300)
            res.destroy(new Error('stub: mid-stream failure'))
            return
          }
        }
        // REPLY_HANG=1: the answer never finishes — the app keeps showing it
        // as a reply being written (the reader while streaming). Title
        // requests still end, as usual.
        if (process.env.REPLY_HANG === '1' && !lastUserMessage(body.messages).startsWith('Question: ')) return
        // Usage chunk: the endpoint's own count of the prompt — the
        // base (simulated earlier context) plus the real request content.
        const promptTokens = promptTokensBase + Math.ceil(
          (body.messages ?? []).reduce((a, m) => a + ((m.content ?? '').length + 4), 0) / 4,
        )
        send({})
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: Math.ceil(full.length / 4) } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      } else {
        // --- non-streamed reply (used by title generation) ---
        res.writeHead(200, { 'Content-Type': 'application/json' })
        // The stub always answers with a fixed title so tests can assert.
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Stub Title' } }] }))
      }
    })
    return
  }

  // --- POST /v1/embeddings --------------------------------------------------
  // Deterministic 3-d vectors ([word count, char count, char-code sum]),
  // so a test can reason about similarity WITHOUT a real embedding model.
  if (req.method === 'POST' && (url.pathname === '/v1/embeddings' || url.pathname === '/embeddings')) {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch {
        /* malformed: answer 400 */
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'stub: malformed embeddings body' } }))
        return
      }
      const input = Array.isArray(body.input) ? body.input : [body.input ?? '']
      const vec = (t) => {
        const s = String(t)
        const words = s.toLowerCase().split(/\s+/).filter(Boolean)
        const sum = [...s].reduce((a, c) => a + (c.codePointAt(0) ?? 0), 0)
        return [words.length, s.length, sum]
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: input.map((t, i) => ({ object: 'embedding', index: i, embedding: vec(t) })) }))
    })
    return
  }

  // The fake SearXNG (GET /search?q&format=json).
  if (req.method === 'GET' && url.pathname === '/search') {
    lastSearch = { auth: req.headers.authorization ?? null, q: url.searchParams.get('q'), format: url.searchParams.get('format') }
    const status = process.env.SEARCH_KEY && lastSearch.auth !== `Bearer ${process.env.SEARCH_KEY}` ? 401 : Number(process.env.SEARCH_STATUS ?? 200)
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(status === 200
      ? { query: lastSearch.q, results: SEARCH_RESULTS.map((r) => ({ url: r.url, title: r.title, content: r.snippet, engine: 'stub', ...(r.date ? { publishedDate: `${r.date}T08:00:00` } : {}) })), answers: [], suggestions: [] }
      : { error: 'stub: search refused' }))
    return
  }
  if (req.method === 'GET' && url.pathname === '/last-search') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(lastSearch))
    return
  }

  // The last non-compressor chat request body, verbatim.
  if (req.method === 'GET' && url.pathname === '/last') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(lastChatBody || '{}')
    return
  }

  // Everything else: a clear 404 so tests fail loudly if they wander.
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: { message: `stub: no route for ${req.method} ${url.pathname}` } }))
})

server.listen(port, host, () => {
  console.log(`stub OpenAI endpoint listening on http://${host}:${port}`)
})
