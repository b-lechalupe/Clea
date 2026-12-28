// Client for the user-configured OpenAI-compatible endpoint.
//
// The whole app speaks to exactly this endpoint (plus an optional separate
// embeddings endpoint). No other network traffic exists.
//
// URL conventions:
// - The user gives one full base URL (host + port, e.g.
//   "http://localhost:12434") in the settings gate.
// - We call OpenAI-style paths on it. If the URL already ends in `/v1`
//   we append `/models` etc. directly; otherwise we prepend `/v1`
//   (standard OpenAI layout, also what llama-swap exposes).

/**
 * Shape of one entry of the `GET /models` response.
 *
 * The OpenAI spec defines only: id, object, created, owned_by,
 * shutdown_date. Routers such as llama-swap add extra fields
 * (e.g. `capabilities.function_calling`, `status.value`). Policy: extra
 * fields are *optional hints, never requirements* — their absence must
 * never block execution (seefor the runtime fallback).
 */
export interface ModelInfo {
  id: string
  // Kept loose on purpose: implementations add many extra fields.
  [extra: string]: unknown
}

/**
 * normalize the user-typed base URL. The user writes host *and* port in
 * one field (e.g. "localhost:12434"); we make the scheme optional and
 * strip trailing slashes.
 */
export function buildBaseUrl(url: string): string {
  let base = url.trim()
  if (!/^https?:\/\//i.test(base)) base = 'http://' + base // be kind: scheme is optional
  return base.replace(/\/+$/, '')
}

/** Return the URL of `GET /models` for a base (handles a trailing /v1). */
function modelsUrl(base: string): string {
  const hasV1 = /\/v1\/?$/.test(base)
  return (hasV1 ? base : base + '/v1') + '/models'
}

/**
 * True when `base` is a plain-HTTP address other than loopback, entered
 * while the page is served over HTTPS. This is a warning, not a block:
 * the user owns the risk of sending prompts and API keys in the clear
 * (a Tailscale or LAN address is often the right setup). Loopback is
 * exempt and silent — the main setup, not a mixed-content concern.
 * The settings UI shows the warning; the fetch paths just go.
 *
 * Total by contract: the settings UI calls this while the user types, so
 * a malformed address (a half-entered "http://", a space) must not throw
 * — it is simply not classifiable, and the fetch paths report real errors.
 */
export function isInsecureHttpFromHttps(base: string, pageProtocol: string): boolean {
  if (!base.trim() || pageProtocol !== 'https:') return false
  let url: URL
  try {
    url = new URL(buildBaseUrl(base)) // also normalizes case + missing scheme
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  const host = url.hostname
  return !(host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host.startsWith('127.'))
}

function authHeaders(apiKey: string): Record<string, string> {
  const key = apiKey.trim()
  return key ? { Authorization: `Bearer ${key}` } : {}
}

/**
 * Human-friendly label for a model.
 *
 * The OpenAI spec guarantees only `id`; routers such as llama-swap or
 * Ollama also expose a `name` meant for display. Use `name` when it is a
 * non-empty string, fall back to the raw id otherwise.
 */
export function modelName(m: ModelInfo): string {
  const name = m.name
  if (typeof name === 'string' && name.trim() !== '') return name.trim()
  return m.id
}

/**
 * list the models an endpoint exposes.
 * Throws Error with a short human-readable reason on failure.
 */
export async function listModels(base: string, apiKey: string): Promise<ModelInfo[]> {
  let response: Response
  try {
    response = await fetch(modelsUrl(base), { headers: authHeaders(apiKey) })
  } catch (err) {
    // Network-level failure (server down, DNS, CORS…).
    throw new Error(`${err instanceof Error ? err.message : String(err)} (is the server running and reachable?)`)
  }
  if (!response.ok) {
    throw new Error(`server answered ${response.status} ${response.statusText}`)
  }
  const body = (await response.json()) as { data?: ModelInfo[] }
  return body.data ?? []
}

/**
 * THE rule for "a model that can answer a conversation" — the chat and both
 * settings show its rows, and only its rows (one model
 * list). A model is a chat model when it is not an embeddings model AND it
 * can produce text:
 *   - llama-swap/Ollama advertise what a model *produces*;
 *     `output_modalities: ["image"]` means it is a picture generator —
 *     picking it in a chat does nothing.
 *   - an embeddings model answers no conversation either (below).
 * Both are hints, not guarantees: when a hint is absent we keep the model
 * (a chat endpoint that says nothing is still a chat endpoint).
 */
export function isChatModel(m: ModelInfo): boolean {
  if (isEmbeddingModel(m)) return false
  const mods = (m.architecture as { output_modalities?: unknown } | undefined)?.output_modalities
  if (!Array.isArray(mods) || mods.length === 0) return true
  return mods.some((x) => x === 'text')
}

/** Same hint for the embedding picker: keep everything when nothing says so. */
export function isEmbeddingModel(m: ModelInfo): boolean {
  const type = String((m.architecture as { model_type?: unknown } | undefined)?.model_type ?? '')
  if (type === 'embedding') return true
  return /embed/i.test(m.id)
}

/**
 * True when the model can SEE images: `architecture.input_modalities`
 * (llama-swap / OpenRouter shape) must be an array containing exactly
 * 'image'. Absent architecture, non-array, empty, or differently-cased
 * entries are false — a missing hint is NEVER read as support, so the
 * composer's `+` only ever offers what the endpoint can take.
 */
export function supportsImages(m: ModelInfo): boolean {
  const mods = (m.architecture as { input_modalities?: unknown } | undefined)?.input_modalities
  return Array.isArray(mods) && mods.includes('image')
}
