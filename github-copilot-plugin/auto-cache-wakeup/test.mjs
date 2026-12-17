import assert from "node:assert/strict"
import { checkpointExpiry, exhausted, initialState, parseArgs, resetState, wakeupDelay } from "./wakeup.mjs"

assert.deepEqual(parseArgs(""), { kind: "toggle" })
assert.deepEqual(parseArgs("off"), { kind: "off" })
assert.deepEqual(parseArgs("3"), { kind: "on", max: 3 })
assert.deepEqual(parseArgs("999"), { kind: "on", max: 50 })
assert.deepEqual(parseArgs("1h"), { kind: "on", windowMs: 3600_000 })
assert.deepEqual(parseArgs("90m"), { kind: "on", windowMs: 5400_000 })
assert.deepEqual(parseArgs("24h"), { kind: "on", windowMs: 8 * 3600_000 })
for (const bad of ["0", "abc", "10s", "0m"]) assert.deepEqual(parseArgs(bad), { kind: "error" })

const counted = initialState({ max: 2 }, 0)
assert.equal(exhausted(counted, 0), false)
assert.equal(exhausted({ ...counted, used: 2 }, 0), true)
assert.deepEqual(resetState({ ...counted, used: 2 }, 50), { ...counted, used: 0, until: undefined })
const windowed = initialState({ windowMs: 3600_000 }, 1000)
assert.equal(windowed.until, 3601_000)
assert.equal(exhausted({ ...windowed, used: 40 }, 3600_999), false)
assert.equal(exhausted(windowed, 3601_000), true)
assert.equal(resetState({ ...windowed, used: 5 }, 2000).until, 3602_000)
assert.equal(exhausted({ enabled: false, used: 0 }, 0), true)

assert.equal(wakeupDelay(300_000, 0, 300_000), 290_000)
assert.equal(wakeupDelay(300_000, 290_000, 300_000), undefined)
assert.equal(wakeupDelay(1800_000, 0, 1800_000), 1790_000)
assert.equal(wakeupDelay(12 * 3600_000, 0, 12 * 3600_000), undefined)
assert.equal(wakeupDelay(12 * 3600_000, 0, undefined), undefined)
assert.equal(wakeupDelay(Number.NaN, 0, undefined), undefined)

const checkpoint = (states, extra = {}) => ({ type: "session.usage_checkpoint", data: { modelCacheState: states }, ...extra })
const events = [
  checkpoint([{ modelId: "old", cacheExpiresAt: "2026-12-04T00:00:00Z", cacheTtlSeconds: 300 }]),
  checkpoint([
    { modelId: "a", cacheExpiresAt: "2026-12-04T00:05:00Z", cacheTtlSeconds: 300 },
    { modelId: "b", cacheExpiresAt: "2026-12-04T00:30:00Z", cacheTtlSeconds: 1800 },
  ]),
  checkpoint([{ modelId: "sub", cacheExpiresAt: "2026-12-04T01:00:00Z" }], { agentId: "x" }),
]
assert.deepEqual(checkpointExpiry(events), { expiresAt: Date.parse("2026-12-04T00:30:00Z"), ttlMs: 1800_000, model: "b" })
assert.equal(checkpointExpiry(events, "a").ttlMs, 300_000)
assert.equal(checkpointExpiry([...events, { type: "session.compaction_complete" }]), undefined)
