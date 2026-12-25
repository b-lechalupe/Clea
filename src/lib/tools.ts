// Tool-calling machinery.
//
// Four families register into the registry below: app-tools.ts (the
// project prompt), wiki-tools.ts, conv-tools.ts and web-tools.ts.
//
// Scope: an executor is registered with the ids it is allowed
// to touch, and nothing else. The host never hands a tool a namespace the
// model could reach on its own — the closure IS the scope.

export interface ToolDefinition {
  name: string
  description: string
  /** JSON Schema of the arguments (OpenAI function-calling format). */
  parameters: Record<string, unknown>
  /** what the user sees in the chat while the tool runs (a readable
   *  line, never raw JSON). A function so it follows the UI language at
   *  call time. Falls back to the tool name. */
  activity?: () => string
  /** What the UI line says once the call is done — a short `detail`
   *  (query, title, …) and the `entryId` of the wiki entry the line links
   *  to. Derived from the arguments or from the result string this tool
   *  itself produces; never shown raw. */
  describe?: (args: Record<string, unknown>, result: string) => ToolCallDescription
  /** when present, the tool is on the wire (and callable) only
   *  while this returns true — checked by the host at list time. A
   *  function, so it never reaches the wire (chat.ts stringifies the
   *  request). */
  available?: () => boolean
}

/** One executed call, in words, for the chat's tool line. */
export interface ToolCallDescription {
  detail?: string
  entryId?: string
  /** the sources of a web search call (http(s) only), read
   *  back from the tool's own result text so a stored answer keeps them. */
  links?: { title: string; url: string }[]
}

/** One call as the model emitted it. `arguments` is the raw JSON string
 *  streamed in pieces by the endpoint. */
export interface ToolCall {
  id: string
  name: string
  arguments: string
}

/** What the host tells every executor about the turn it is running in.
 *  The scope is the CONVERSATION's project, not whichever
 *  project is active in the UI: the user may switch or delete the active
 *  project mid-turn, and the executors must not follow. */
export interface ToolContext {
  projectId: string
  /** The turn's abort signal: Stop must end the whole turn, tools included. */
  signal: AbortSignal
}

export type ToolExecutor = (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>

/** per-tool properties the host checks, not the model:
 *  `readOnly` — the executor writes nothing to the database;
 *  `network` — the executor leaves the device (web search/fetch, MCP).
 *  Both default false: a local, stateless tool says nothing and inherits
 *  the confidential-chat allowance correctly. */
export interface ToolProperties {
  readOnly?: boolean
  network?: boolean
}

const registry = new Map<string, { def: ToolDefinition; run: ToolExecutor; props: ToolProperties }>()

export function registerTool(def: ToolDefinition, run: ToolExecutor, props: ToolProperties = {}): void {
  registry.set(def.name, { def, run, props })
}

function isAvailable(t: { def: ToolDefinition }): boolean {
  return t.def.available ? t.def.available() : true
}

/** The `tools` field of the request. Empty list => the field is omitted. */
export function toolDefinitions(): ToolDefinition[] {
  return [...registry.values()].filter(isAvailable).map((t) => t.def)
}

/** what a confidential conversation may call — local AND read-only.
 *  The property, not an allow-list: a future `wiki_search` twin that
 *  fetches remotely fails `network` and is excluded automatically. */
export function confidentialToolDefinitions(): ToolDefinition[] {
  return [...registry.values()]
    .filter((t) => isAvailable(t) && t.props.readOnly && !t.props.network)
    .map((t) => t.def)
}

/** Did this call possibly change something? A tool is a writer
 *  unless it declares `readOnly`; an unknown name (an old trace read by a
 *  newer build) counts as write — the safe side: keep the trace. */
export function isWriteTool(name: string): boolean {
  const entry = registry.get(name)
  return !entry || !entry.props.readOnly
}

/** human-readable activity line for a call. */
export function toolActivity(name: string): string {
  return registry.get(name)?.def.activity?.() ?? name
}

/** Describe one executed call for the UI (ToolDefinition.describe).
 *  Unknown tools, tools without a describe, and unparseable arguments
 *  give {} — the line falls back to its plain label. */
export function describeToolCall(call: ToolCall, result: string): ToolCallDescription {
  const describe = registry.get(call.name)?.def.describe
  if (!describe) return {}
  let args: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(call.arguments || '{}')
    if (typeof parsed === 'object' && parsed !== null) args = parsed as Record<string, unknown>
  } catch {
    /* malformed arguments: describe with an empty object */
  }
  return describe(args, result) ?? {}
}

/** Run one call. A missing or broken tool comes back as readable text the
 *  model can recover from — it never throws into the chat. The ONE
 *  exception is the turn's own abort: Stop must end the turn even
 *  while a tool is running, so an AbortError propagates to the caller
 *  instead of being reported back to the model. */
export async function executeToolCall(call: ToolCall, ctx: ToolContext): Promise<string> {
  const entry = registry.get(call.name)
  if (!entry || (entry.def.available && !entry.def.available()))
    return `Tool "${call.name}" is not available on this device.`
  try {
    // Race the call against the turn's abort signal — a tool that
    // never settles (e.g. wiki_search behind a dead endpoint) must not
    // make Stop a no-op.
    const result = await new Promise<string>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
      if (ctx.signal.aborted) {
        onAbort()
        return
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true })
      entry.run(JSON.parse(call.arguments || '{}'), ctx).then(
        (text) => {
          ctx.signal.removeEventListener('abort', onAbort)
          resolve(text)
        },
        (err) => {
          ctx.signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
    return result
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err
    return `Tool "${call.name}" failed: ${err instanceof Error ? err.message : String(err)}`
  }
}
