import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { test } from "node:test"
import { applyWakeupRequest, makeWakeupRequest, wakeupHit } from "./wakeup.ts"

const request = (path, body, headers = {}) => new Request("https://example.test" + path, {
  method: "POST",
  headers: { "content-type": "application/json", "x-session-id": "session", authorization: "Bearer test", ...headers },
  body: JSON.stringify(body),
})
const responses = {
  model: "gpt-6.2-sol", instructions: "System", input: [{ role: "user", content: "Keep the exact prefix" }],
  tools: [{ type: "function", name: "example", parameters: { type: "object" } }],
  prompt_cache_key: "original-key", prompt_cache_options: { mode: "implicit", ttl: "30m" },
  reasoning: { effort: "medium" }, stream: true, store: true,
}
const messages = {
  model: "claude-test", system: [{ type: "text", text: "System", cache_control: { type: "ephemeral", ttl: "1h" } }],
  messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
  max_tokens: 8192, thinking: { type: "enabled", budget_tokens: 4096 }, stream: true,
}

test("replay preserves prompt, cache key, routing and Claude breakpoints", async () => {
  const original = request("/responses", responses, { "content-length": "12" })
  const replay = await makeWakeupRequest(original, "responses", "30m")
  assert.equal(original.bodyUsed, false)
  const prompt = "Cache wakeup: [unique marker]"
  const transient = request("/responses", { ...responses, input: [{ role: "user", content: prompt }] }, {
    "content-length": "12", authorization: "Bearer fresh", "x-session-id": "native-session",
  })
  const signal = new AbortController().signal
  const outgoing = await applyWakeupRequest(transient, replay, prompt, signal)
  assert.equal(outgoing.url, original.url)
  assert.equal(outgoing.headers.get("x-session-id"), "native-session")
  assert.equal(outgoing.headers.get("authorization"), "Bearer fresh")
  assert.equal(outgoing.headers.has("content-length"), false)
  assert.equal(outgoing.redirect, "error")
  assert.deepEqual(await outgoing.json(), { ...responses, stream: true, store: false, max_output_tokens: 16 })
  assert.equal(await applyWakeupRequest(transient, replay, "other plugin's prompt", signal), undefined)
  await assert.rejects(applyWakeupRequest(request("/other/responses", { input: prompt }), replay, prompt, signal), /transport changed/)

  const claude = await makeWakeupRequest(request("/v1/messages", messages), "messages", "5m")
  assert.equal(claude.ttl, "1h")
  assert.deepEqual(JSON.parse(claude.body), messages)
  const short = { ...messages, thinking: undefined }
  assert.equal(JSON.parse((await makeWakeupRequest(request("/v1/messages", short), "messages", "1h")).body).max_tokens, 1)
  assert.equal(wakeupHit({ text: "OK" }), false)
  assert.equal(wakeupHit({ tokens: { cache: { read: 1 } } }), true)
})

test("skip stateful, compressed, unsupported and long-lived wire requests", async () => {
  for (const body of [
    { ...responses, input: [] }, { ...responses, previous_response_id: "resp" }, { ...responses, conversation: "conv" },
    { ...responses, background: true }, { ...responses, prompt_cache_options: { ttl: "12h" } },
  ]) assert.equal(await makeWakeupRequest(request("/responses", body), "responses", "30m"), undefined)
  assert.equal(await makeWakeupRequest(request("/responses", responses, { "content-encoding": "gzip" }), "responses", "30m"), undefined)
  assert.equal(await makeWakeupRequest(request("/responses", responses), "responses", "12h"), undefined)
})

test("background wakeup waits for idle, renews on hit, stops on miss, and cancels on a new turn", async (t) => {
  // Minimal host mock. No durable session prompt/synthetic method exists: using one would fail this test.
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "@opencode/plugin" || specifier === "@opencode/plugin/rpc") {
      return { shortCircuit: true, url: "data:text/javascript,export const Plugin = { define: v => v }; export const Rpc = Plugin" }
    }
    return next(specifier, context)
  } })
  const { default: plugin } = await import("./server.ts").finally(() => hook.deregister())
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 })
  const hooks = new Map(), storage = new Map(), published = []
  let command, status, releaseIdle, calls = 0, pendingSignal
  const model = { providerID: "github-copilot", id: responses.model, variant: "cache-30m" }
  const cleanup = await plugin.setup({
    options: {},
    rpc: { register: (_, methods) => {
      status = methods.status
      return { events: { emit: (_, state) => published.push(state) } }
    } },
    storage: { get: (name) => storage.get(name), set: (name, value) => storage.set(name, value) },
    model: { transform: (transform) => transform({
      provider: { get: () => undefined },
      list: () => [{ id: model.id, modelID: model.id, package: "@opencode/ai/providers/openai-compatible-responses" }],
      update: (_, __, update) => update({ variants: [] }),
    }) },
    command: { transform: (transform) => transform({ add: (definition) => { command = definition.execute } }) },
    session: {
      hook: (name, callback) => hooks.set(name, callback),
      wait: () => releaseIdle ? undefined : new Promise((resolve) => { releaseIdle = resolve }),
      get: () => ({ model, time: {}, outcome: "succeeded" }),
      generate: async ({ sessionID, prompt }) => {
        const event = { sessionID, model, kind: "generate", request: request("/responses", { ...responses, input: prompt }) }
        await hooks.get("http.request")(event)
        assert.deepEqual(await event.request.json(), { ...responses, stream: true, store: false, max_output_tokens: 16 })
        calls++
        if (calls === 3) {
          pendingSignal = event.request.signal
          await new Promise((_, reject) => pendingSignal.addEventListener("abort", () => reject(pendingSignal.reason), { once: true }))
        }
        return { text: "OK", tokens: { cache: { read: calls === 1 ? 2048 : 0 } } }
      },
    },
  })
  t.after(cleanup)
  const sessionID = "session"
  const seed = () => hooks.get("http.request")({ sessionID, kind: "primary", model, request: request("/responses", responses) })
  const tick = async (ms) => {
    t.mock.timers.tick(ms)
    await new Promise(setImmediate)
  }
  await seed() // Enabling after a normal request still works.
  await command({ sessionID, prompt: { text: "3" } })
  await tick(1_790_000)
  assert.equal(calls, 0)
  releaseIdle()
  await tick(0)
  assert.equal(calls, 1)
  assert.equal((await status({ sessionID })).used, 1)
  assert.equal(published.at(-1).refreshedAt, Date.now())
  await tick(1_790_000)
  assert.equal(calls, 2)
  assert.equal((await status({ sessionID })).used, 2)
  await tick(1_800_000)
  assert.equal(calls, 2)

  await seed()
  await hooks.get("prompt")({ sessionID })
  assert.equal((await status({ sessionID })).used, 0)
  await tick(1_800_000)
  assert.equal(calls, 2)

  await seed()
  await hooks.get("model.request")({ sessionID, kind: "primary" }) // New turn with no HTTP payload (e.g. WS).
  await tick(1_800_000)
  assert.equal(calls, 2)

  await seed()
  await tick(1_790_000)
  assert.equal(calls, 3)
  assert.equal(pendingSignal.aborted, false)
  await command({ sessionID, prompt: { text: "" } })
  assert.equal(pendingSignal.aborted, true)
  assert.equal((await status({ sessionID })).enabled, false)
  await tick(1_800_000)
  assert.equal(calls, 3)
})
