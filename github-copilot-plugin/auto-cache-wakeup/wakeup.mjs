export const defaultCount = 10
export const maxCount = 50
export const maxWindowMs = 8 * 3600_000
export const leadMs = 10_000
// Reads of very long caches may not extend them; waking those would only pay for a new write.
export const maxWakeTtlMs = 2 * 3600_000

const units = { m: 60_000, h: 3600_000 }

// "" -> toggle; "3" -> 3 wakeups; "1h" / "90m" -> keep warm for that long; "off" -> disable.
export function parseArgs(text) {
  const arg = String(text ?? "").trim().toLowerCase()
  if (arg === "") return { kind: "toggle" }
  if (arg === "off" || arg === "stop") return { kind: "off" }
  const count = /^(\d+)$/.exec(arg)
  if (count) {
    const n = Number(count[1])
    return n >= 1 ? { kind: "on", max: Math.min(n, maxCount) } : { kind: "error" }
  }
  const window = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr)$/.exec(arg)
  if (window) {
    const ms = Number(window[1]) * units[window[2][0]]
    return ms >= 60_000 ? { kind: "on", windowMs: Math.min(ms, maxWindowMs) } : { kind: "error" }
  }
  return { kind: "error" }
}

export function initialState(args, now) {
  return args.windowMs !== undefined
    ? { enabled: true, used: 0, max: undefined, until: now + args.windowMs, windowMs: args.windowMs }
    : { enabled: true, used: 0, max: args.max ?? defaultCount, until: undefined, windowMs: undefined }
}

// A message you type restarts the budget: the count from zero, the window from now.
export function resetState(state, now) {
  if (!state.enabled) return state
  return { ...state, used: 0, until: state.windowMs !== undefined ? now + state.windowMs : undefined }
}

export function exhausted(state, now) {
  if (!state.enabled) return true
  if (state.max !== undefined && state.used >= state.max) return true
  return state.until !== undefined && now >= state.until
}

// Milliseconds until the wakeup ten seconds before expiry; undefined when it is too late or not worth it.
export function wakeupDelay(expiresAt, now, ttlMs) {
  if (!Number.isFinite(expiresAt)) return
  if (ttlMs !== undefined && ttlMs > maxWakeTtlMs) return
  if (ttlMs === undefined && expiresAt - now > maxWakeTtlMs) return
  const delay = expiresAt - leadMs - now
  return delay > 0 ? delay : undefined
}

export function parseExpiry(value) {
  if (typeof value !== "string") return
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : undefined
}

// Latest unexpired cache expiry for the main agent from a checkpoint's modelCacheState.
export function checkpointExpiry(events, model) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.agentId) continue
    if (event?.type === "session.compaction_complete") return
    if (event?.type !== "session.usage_checkpoint") continue
    const states = Array.isArray(event.data?.modelCacheState) ? event.data.modelCacheState : []
    const matching = states.filter((state) => !model || state?.modelId === model)
    let best
    for (const state of matching) {
      const expiresAt = parseExpiry(state?.cacheExpiresAt)
      if (expiresAt === undefined || (best && best.expiresAt >= expiresAt)) continue
      const ttl = state?.cacheTtlSeconds
      best = { expiresAt, ttlMs: Number.isInteger(ttl) && ttl > 0 ? ttl * 1000 : undefined, model: state.modelId }
    }
    return best
  }
}

export function describe(state, now) {
  if (!state.enabled) return "Auto cache wakeup is off."
  if (state.until !== undefined) {
    const minutes = Math.max(0, Math.ceil((state.until - now) / 60_000))
    return `Auto cache wakeup is on for ${minutes} more min (${state.used} sent).`
  }
  return `Auto cache wakeup is on: ${state.max - state.used} of ${state.max} wakeups left.`
}
