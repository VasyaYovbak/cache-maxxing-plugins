import type { SessionMessageInfo } from "@opencode/client"

export const copilot = "github-copilot"
export const messagesPackage = "@opencode/ai/providers/anthropic"
const responsesPackage = "@opencode/ai/providers/openai-compatible-responses"

const cacheRoutes = { "5m": "messages", "1h": "messages", "30m": "responses", "12h": "responses" } as const
export type CacheTTL = keyof typeof cacheRoutes
type MessagesTTL = "5m" | "1h"
export const cacheRoute = (ttl: CacheTTL) => cacheRoutes[ttl]
export const sameVariant = (a: string | undefined, b: string | undefined) => (a ?? "default") === (b ?? "default")
// TTL assumed when a request sends none: Anthropic's default, and OpenAI's default for GPT-5.6+ Responses.
export const defaultRouteTTL = { messages: "5m", responses: "30m" } as const

export function copilotCacheRoute(modelID: string, pkg: string | undefined) {
  if (pkg === messagesPackage) return "messages"
  // Responses is shared by other vendors. Only GPT-5.6+ implements this TTL field.
  const version = pkg === responsesPackage && /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(modelID)
  if (version && (Number(version[1]) > 5 || (version[1] === "5" && Number(version[2]) >= 6))) return "responses"
}

// "medium+cache-1h" -> { base: "medium", cache: "cache-1h" }; a plain reasoning ID has no cache part.
export function splitVariant(id: string | undefined, caches: ReadonlyMap<string, CacheTTL>) {
  if (!id) return {}
  const at = id.lastIndexOf("+")
  const suffix = at > 0 ? id.slice(at + 1) : id
  if (caches.has(suffix)) return { base: at > 0 ? id.slice(0, at) : undefined, cache: suffix }
  return { base: id }
}

export function cacheVariants(value: unknown): Map<string, CacheTTL> {
  if (value === undefined) return new Map([["cache-1h", "1h"], ["cache-30m", "30m"], ["cache-12h", "12h"]])
  const variants = new Map<string, CacheTTL>()
  if (record(value)) {
    for (const [id, ttl] of Object.entries(value)) {
      if (id !== "default" && /^[\w.-]+$/.test(id) && typeof ttl === "string" && Object.hasOwn(cacheRoutes, ttl)) {
        variants.set(id, ttl as CacheTTL)
      }
    }
  }
  return variants
}

// Only touch wire-level breakpoints, never tool inputs, schemas, or prompt content.
export async function withMessagesTTL(request: Request, ttl: MessagesTTL) {
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim()
  const encoding = request.headers.get("content-encoding")
  if (request.bodyUsed || request.method !== "POST") return request
  if (!new URL(request.url).pathname.endsWith("/v1/messages") || type !== "application/json") return request
  if (encoding && encoding !== "identity") return request

  const body: unknown = await request.clone().json().catch(() => undefined)
  if (!record(body) || !Array.isArray(body.messages) || typeof body.model !== "string") return request

  let marked = false
  const update = (block: unknown) => {
    if (!record(block) || !record(block.cache_control) || block.cache_control.type !== "ephemeral") return
    block.cache_control.ttl = ttl
    marked = true
  }
  update(body)
  if (Array.isArray(body.system)) body.system.forEach(update)
  if (Array.isArray(body.tools)) body.tools.forEach(update)
  for (const message of body.messages) {
    if (!record(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      update(block)
      if (record(block) && block.type === "tool_result" && Array.isArray(block.content)) block.content.forEach(update)
    }
  }
  // Preserve native placement and the four-breakpoint cap; use automatic placement only if there are no markers.
  if (!marked) {
    if (body.cache_control !== undefined) return request
    body.cache_control = { type: "ephemeral", ttl }
  }

  const headers = new Headers(request.headers)
  headers.delete("content-length")
  return new Request(request, { headers, body: JSON.stringify(body) })
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function ttlSeconds(ttl: unknown) {
  const match = typeof ttl === "string" && /^(\d+)(ms|s|m|h|d)$/.exec(ttl)
  if (!match) return
  const units: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86_400 }
  const seconds = Number(match[1]) * units[match[2]!]
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

export const wakeupDefault = 10
const wakeupLead = 10_000

// "/auto-cache-wakeup 3" -> 3; a missing, zero, or non-numeric value uses the default; the cap is 50.
export function wakeupMax(text: string | undefined) {
  const n = Number(/\d+/.exec(text ?? "")?.[0])
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 50) : wakeupDefault
}

// Milliseconds until a wakeup ten seconds before the cache written at startedAt expires; undefined if already too late.
export function wakeupDelay(startedAt: number, ttl: unknown, now: number) {
  const seconds = ttlSeconds(ttl)
  if (seconds === undefined) return
  const delay = startedAt + seconds * 1000 - wakeupLead - now
  return delay > 0 ? delay : undefined
}

// Reading a long-lived prefix does not restart its twelve-hour write clock.
export function cacheStart(messages: readonly SessionMessageInfo[], index: number, ttl: unknown) {
  const last = messages[index]
  if (last?.type !== "assistant") return
  if (ttl !== "12h") return last.time.created
  for (let i = index; i >= 0; i--) {
    const message = messages[i]
    if (message?.type === "compaction") break
    if (message?.type === "assistant" && message.finish && !message.error && (message.tokens?.cache.write ?? 0) > 0 &&
        message.model.providerID === last.model.providerID && message.model.id === last.model.id &&
        sameVariant(message.model.variant, last.model.variant)) return message.time.created
  }
}

export function countdown(remaining: number | undefined, ttl: number | undefined) {
  if (remaining === undefined) return { text: "TTL unknown", state: "unknown" } as const
  if (remaining <= 0) return { text: "Expired (est.)", state: "cold" } as const
  const seconds = Math.ceil(remaining)
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .slice(seconds < 3600 ? 1 : 0).map((n) => String(n).padStart(2, "0")).join(":")
  return { text: `~${clock} left`, state: ttl !== undefined && remaining * 5 < ttl ? "warning" : "warm" } as const
}
