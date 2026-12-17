import assert from "node:assert/strict"
import { cacheStart, cacheVariants, copilotCacheRoute, countdown, splitVariant, withMessagesTTL, wakeupDelay, wakeupMax } from "./cache.ts"

const marker = { type: "ephemeral" }
const body = {
  model: "claude-test",
  system: [{ type: "text", text: "system", cache_control: marker }],
  tools: [{ name: "tool", input_schema: { properties: { cache_control: marker } }, cache_control: marker }],
  messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: marker }] }],
}
const request = (path, data = body, headers = {}) => new Request("https://example.test" + path, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(data),
})
const original = request("/v1/messages", body, { "content-length": "42" })
const rewritten = await withMessagesTTL(original, "1h")
assert.equal(original.bodyUsed, false)
assert.equal(rewritten.headers.has("content-length"), false)
assert.deepEqual(await rewritten.json(), {
  ...body,
  system: [{ ...body.system[0], cache_control: { ...marker, ttl: "1h" } }],
  tools: [{ ...body.tools[0], cache_control: { ...marker, ttl: "1h" } }],
  messages: [{ ...body.messages[0], content: [{ ...body.messages[0].content[0], cache_control: { ...marker, ttl: "1h" } }] }],
})
const plain = request("/v1/messages", { model: "claude-test", messages: [] })
assert.deepEqual((await (await withMessagesTTL(plain, "5m")).json()).cache_control, { ...marker, ttl: "5m" })
for (const untouched of [request("/responses"), request("/v1/messages", body, { "content-encoding": "gzip" })]) {
  assert.equal(await withMessagesTTL(untouched, "1h"), untouched)
}
assert.deepEqual([...cacheVariants({ long: "1h", invalid: "3h", "bad name": "5m" })], [["long", "1h"]])
assert.deepEqual([undefined, 60, 59, 0].map((left) => countdown(left, 300).state), ["unknown", "warm", "warning", "cold"])

const responses = "@opencode/ai/providers/openai-compatible-responses"
assert.deepEqual(
  ["gpt-5.3-codex", "gpt-5.6-sol", "gpt-6.2-sol", "grok-4.7", "mai-code-2"].map((id) => copilotCacheRoute(id, responses)),
  [undefined, "responses", "responses", undefined, undefined],
)
assert.equal(copilotCacheRoute("gpt-6.2-sol", "@opencode/ai/providers/openai-compatible"), undefined)

const assistant = (created, write) => ({
  type: "assistant", finish: "stop", time: { created }, tokens: { cache: { write } },
  model: { providerID: "github-copilot", id: "gpt-6.2-sol", variant: "cache-12h" },
})
const written = assistant(100, 1000)
const readOnly = assistant(200, 0)
assert.equal(cacheStart([written, readOnly], 1, "12h"), 100)
assert.equal(cacheStart([written, { type: "compaction" }, readOnly], 2, "12h"), undefined)
assert.equal(countdown(43_199, 43_200).text, "~11:59:59 left")
const caches = cacheVariants(undefined)
assert.deepEqual(splitVariant("medium+cache-1h", caches), { base: "medium", cache: "cache-1h" })
assert.deepEqual(splitVariant("cache-12h", caches), { base: undefined, cache: "cache-12h" })
assert.deepEqual(splitVariant("high", caches), { base: "high" })
assert.deepEqual(splitVariant(undefined, caches), {})
assert.equal(wakeupMax(undefined), 10)
assert.equal(wakeupMax("/auto-cache-wakeup 3"), 3)
assert.equal(wakeupMax("0"), 10)
assert.equal(wakeupMax("999"), 50)
assert.equal(wakeupDelay(0, "5m", 0), 290_000)
assert.equal(wakeupDelay(0, "5m", 290_000), undefined)
assert.equal(wakeupDelay(0, undefined, 0), undefined)
