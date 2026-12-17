import { cacheRoute, type CacheTTL } from "./cache.ts"

type Route = ReturnType<typeof cacheRoute>
export type WakeupRequest = { url: string; body: string; ttl: CacheTTL }

// Snapshot the actual wire prompt, not credentials or a reconstruction from chat history.
export async function makeWakeupRequest(request: Request, route: Route, ttl: CacheTTL): Promise<WakeupRequest | undefined> {
  const url = new URL(request.url)
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim()
  const encoding = request.headers.get("content-encoding")
  if (request.bodyUsed || request.method !== "POST" || url.protocol !== "https:" || type !== "application/json" ||
    (encoding && encoding !== "identity") || route !== cacheRoute(ttl)) return
  if (!url.pathname.endsWith(route === "messages" ? "/v1/messages" : "/responses")) return
  const body: unknown = await request.clone().json().catch(() => undefined)
  if (!record(body) || typeof body.model !== "string") return

  if (route === "messages") {
    if (!Array.isArray(body.messages) || !body.messages.length) return
    // Respect explicit wire TTLs, including model settings outside this plugin's variants.
    const blocks: unknown[] = [body, ...array(body.tools), ...array(body.system)]
    for (const message of body.messages) {
      if (!record(message)) continue
      for (const block of array(message.content)) {
        blocks.push(block)
        if (record(block) && block.type === "tool_result") blocks.push(...array(block.content))
      }
    }
    const limits = blocks.filter(record).filter((block) => record(block.cache_control))
      .map((block) => (block.cache_control as Record<string, unknown>).ttl ?? "5m")
    if (limits.some((limit) => limit !== "5m" && limit !== "1h")) return
    if (limits.length) ttl = limits.includes("5m") ? "5m" : "1h"
    // Do not change thinking settings (which can affect cache hits or require a larger budget).
    if (body.thinking === undefined || (record(body.thinking) && body.thinking.type === "disabled")) {
      body.max_tokens = 1
    }
  } else {
    // Deltas and stored conversations cannot be replayed as standalone requests.
    if ((!Array.isArray(body.input) && typeof body.input !== "string") || !body.input.length ||
      body.previous_response_id != null || body.conversation != null || body.prompt_cache_retention === "24h") return
    const options = body.prompt_cache_options
    if (record(options) && options.ttl !== undefined && options.ttl !== "30m") return
    if (ttl !== "30m") return
    body.store = false
    if (body.background === true) return
    body.max_output_tokens = 16
    delete body.stream_options
  }
  // The host's native generation pipeline consumes a streaming response.
  body.stream = true
  return { url: request.url, body: JSON.stringify(body), ttl }
}

// Only rewrite the transient call we started. Other plugins can use generate in the same session.
export async function applyWakeupRequest(request: Request, snapshot: WakeupRequest, prompt: string, signal: AbortSignal) {
  const content = await request.clone().text()
  if (!content.includes(JSON.stringify(prompt))) return
  signal.throwIfAborted()
  if (request.url !== snapshot.url || request.method !== "POST" ||
    request.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json" ||
    ![null, "identity"].includes(request.headers.get("content-encoding"))) {
    throw new Error("Cache wakeup transport changed")
  }
  // Keep the host's current auth/session headers, not those from the older primary request.
  const headers = new Headers(request.headers)
  for (const name of ["content-length", "transfer-encoding", "content-encoding", "content-digest"]) headers.delete(name)
  return new Request(request, { headers, body: snapshot.body, redirect: "error", signal: AbortSignal.any([request.signal, signal]) })
}

export function wakeupHit(result: unknown) {
  // OpenCode 2.5.1 returns usage for transient generates (older SDK typings only list text).
  return record(result) && record(result.tokens) && record(result.tokens.cache) &&
    typeof result.tokens.cache.read === "number" && result.tokens.cache.read > 0
}

const array = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
