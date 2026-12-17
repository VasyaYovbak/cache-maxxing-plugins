# OpenCode cache plugin

Sidebar cache countdown, USD input estimate, and `/cache` variants for GitHub Copilot. Requires OpenCode 2.4.4+. It needs no extra packages or separate login.

## Agent install

1. Get the absolute path: `realpath .` (run from this folder).
2. In the project's `opencode.json(c)` or `~/.config/opencode/opencode.json(c)`, add it to `plugins` and keep existing entries:
   ````jsonc
   { "plugins": ["/absolute/path/to/opencode-plugin"] }
   ````
3. Run `/reload` in the TUI, or restart OpenCode.
4. Check: the sidebar shows **Prompt cache** after a Copilot request, and `/cache` lists variants.

Tests: `node --test test.mjs test-wakeup.mjs` (Node 22.18+). The repo's root `opencode.jsonc` enables this plugin locally.

## Sidebar

The **Prompt cache** section appears in the session sidebar. It shows the selected model's countdown for the last completed request, and a one-second countdown if it has both cache activity and a usable lifetime. Yellow means less than 20% remains; red means estimated expiry. `NO_COLOR=1` disables those colors.

Copilot input estimates use OpenCode's model catalog prices, in USD. Long-context tiers from the catalog apply when the request exceeds a tier's size. `hit` assumes all estimated context is served from cache; `cold` uses a cache-write price if present, otherwise the uncached input price. The Copilot catalog may omit write surcharges; this is not a billing quote.

## Cache variants on GitHub Copilot

GitHub Copilot's personal, business and enterprise connections share the `github-copilot` provider ID in OpenCode. Cache options depend on the selected model **and** its API:

| Model and route | Variants | Behavior |
| --- | --- | --- |
| Claude on `/v1/messages` | `cache-1h` (default is 5 minutes, no variant needed) | Rewrites `cache_control.ttl` on the existing breakpoints of primary HTTP requests, including tool-loop calls. Skips compressed requests. |
| GPT-5.6 and later on `/responses` | `cache-30m`, `cache-12h` | Sets [`prompt_cache_options.ttl`](https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime) using the native variant body. A read does not restart the 12-hour clock: the sidebar needs a reported write for that model and variant since the last compaction. |
| Gemini, Grok, Kimi, MAI Code, older GPT | No built-in TTL override | Shows reported tokens and catalog estimates, with `Auto cache · TTL unknown`. Their Copilot routes don't have a confirmed configurable TTL here. |

In the TUI, type **/cache** (or run "Set cache variant" from the command palette) on a GitHub Copilot model and pick Model default, cache-30m, or cache-12h. Only the variants that model supports are listed. The reasoning part (for example `medium`) is kept. You can also use the CLI: `opencode run -m github-copilot/gpt-6.2-sol#cache-12h '…'`. Default requests and other existing variants are unchanged.

The cache part and the reasoning part are one variant in OpenCode, so the plugin also adds combined IDs such as `medium+cache-1h` for each catalog reasoning variant. `/cache` changes only the cache part. Reasoning variants declared in your own config are applied after the plugin runs, so they get no combined cache IDs; declare those combinations in the config yourself. If a custom model is added late by project config, declare its variants in the model's config; for a custom Responses variant, include the appropriate request `body` there too.

To rename or limit the Copilot variants, replace the plugin entry with the object form (use the absolute path outside this project). The map replaces the defaults: use `5m` or `1h` for Claude and `30m` or `12h` for GPT Responses. An empty map keeps the sidebar and disables custom requests.

````jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-plugin",
      "options": { "copilotVariants": { "claude-hour": "1h", "gpt-half-day": "12h" } },
    },
  ],
}
````

For other endpoints, use OpenCode's native [`settings.cache.ttl`](https://opencode.ai/docs/models#cache-lifetime) at provider/model level or a [model variant's `body`](https://opencode.ai/docs/providers#requests) for a supported wire field. For example, a supported older OpenAI endpoint can accept `"body": { "prompt_cache_retention": "24h" }`; that is a maximum, not a 24-hour countdown. There is no universal cache-control field: unsupported routes may ignore or reject a TTL, and the plugin doesn't inject an Anthropic field into other protocols.

**A requested lifetime is not a confirmed lifetime.** The sidebar uses the last request's start time, observed usage, and requested or expected TTL; OpenCode does not expose a provider-confirmed expiry to this plugin. Wakeups (below) are the only requests the plugin sends by itself. A longer cache write can cost more.

## Auto-wakeup

On OpenCode **2.5.1+**, `/auto-cache-wakeup [N]` keeps supported 5-minute, 1-hour, and 30-minute Copilot caches warm while you are away. About 10 seconds before estimated expiry, it uses OpenCode's transient session generation with the last primary HTTPS request's prompt, tools, cache breakpoints, and cache key. Neither the wakeup prompt nor the response appears in chat, but OpenCode adds the reported tokens to that session's usage. Wakeups are real, billable requests; an unsuccessful attempt can still cost credits. The plugin schedules another wakeup only if the provider reports cached input tokens.

`N` (default 10, max 50) caps attempts. The counter resets when you send a message. Run the command again to turn it off. Replay data is kept only in memory until estimated expiry, so after a restart (or if no replayable request is available), send a normal message to seed it. The sidebar uses confirmed cache hits to update its estimated countdown. Wakeups are skipped for 12-hour caches, WebSocket-only turns, and unsupported payloads; there is no chat-message fallback.
