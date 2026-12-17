import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { cacheRoute, cacheStart, cacheVariants, copilot, copilotCacheRoute, countdown, defaultRouteTTL, messagesPackage, sameVariant, splitVariant, ttlSeconds } from "./cache.ts"
import { CacheWakeup, type WakeupStatus } from "./rpc.ts"

function prices(size: number, rates: { input: number; cache: { read: number; write: number } }) {
  const format = (rate: number) => {
    const amount = size * rate / 1_000_000 // catalog rates are USD per 1M tokens.
    return "$" + amount.toFixed(amount < 0.01 ? 4 : 2)
  }
  return { hit: format(rates.cache.read) + " hit", cold: format(rates.cache.write || rates.input) + " cold" }
}

function Sidebar(props: { ctx: Plugin.Context; sessionID: string; variants: ReturnType<typeof cacheVariants> }) {
  const { ctx } = props
  const [now, setNow] = createSignal(Date.now())
  const interval = setInterval(() => setNow(Date.now()), 1_000)
  onCleanup(() => clearInterval(interval))
  const wakeup = wakeupStatus(props)
  const usage = createMemo(() => {
    const session = ctx.data.session.get(props.sessionID)
    const selected = ctx.ui.model.current()
    if (!selected) return
    const all = ctx.data.session.message.list(props.sessionID)
    const revert = all.findIndex((message) => message.id === session?.revert?.messageID)
    const messages = revert < 0 ? all : all.slice(0, revert)
    const index = messages.findLastIndex((message) => message.type === "compaction" ||
      (message.type === "assistant" && message.finish && !message.error && message.tokens))
    const last = messages[index]
    if (last?.type !== "assistant" || !last.tokens) return
    if (last.model.providerID !== selected.providerID || last.model.id !== selected.modelID ||
        !sameVariant(last.model.variant, selected.variant)) return
    const model = ctx.data.location.model.list(session?.location)?.find((item) =>
      item.providerID === selected.providerID && item.id === selected.modelID)
    const hosted = selected.providerID === copilot
    const anthropic = model?.package === messagesPackage
    const variant = model?.variants.find((item) => item.id === selected.variant)
    const route = model && hosted ? copilotCacheRoute(model.modelID, model.package) : undefined
    const cache = splitVariant(selected.variant, props.variants).cache
    const configured = cache ? props.variants.get(cache) : undefined
    const declared = variant?.body?.cache_control?.ttl ?? model?.body?.cache_control?.ttl ??
      variant?.body?.prompt_cache_options?.ttl ?? model?.body?.prompt_cache_options?.ttl ??
      model?.settings?.cache?.ttl
    const fallback = route === "responses" ? defaultRouteTTL.responses : anthropic ? defaultRouteTTL.messages : undefined
    const ttl = (route === "messages" && configured && cacheRoute(configured) === route ? configured : undefined) ?? declared ?? fallback
    const retention = variant?.body?.prompt_cache_retention ?? model?.body?.prompt_cache_retention
    // Legacy OpenAI retention is an upper bound, not a 24-hour TTL.
    const extended = retention === "24h"
    const duration = extended ? undefined : ttlSeconds(ttl)
    const { read, write } = last.tokens.cache
    const size = last.tokens.input + read + write + last.tokens.output + last.tokens.reasoning
    const rates = model?.cost.filter((rate) => !rate.tier || size > rate.tier.size)
      .sort((a, b) => (b.tier?.size ?? 0) - (a.tier?.size ?? 0))[0]
    const wake = wakeup.state()
    const refresh = ttl !== "12h" && wake?.modelID === selected.modelID && sameVariant(wake.variant, selected.variant) &&
      (wake.refreshedAt ?? 0) >= last.time.created ? wake.refreshedAt : undefined
    return { ttl: duration, read, write, start: duration === undefined ? undefined : refresh ?? cacheStart(messages, index, ttl),
      unknown: extended ? "24h max · TTL unknown" : hosted && model && !route && duration === undefined ? "Auto cache · TTL unknown" : undefined,
      input: hosted && size > 0 && rates && rates.input > 0 && rates.cache.read > 0 ? prices(size, rates) : undefined }
  })

  return (
    <box flexDirection="column">
      <text fg={ctx.theme.text.base}><b>Prompt cache</b></text>
      <Show when={usage()} fallback={<text fg={ctx.theme.text.muted}>No usage for selected model</text>}>
        {(entry) => {
          const timer = createMemo(() => {
            const { read, write, ttl, start } = entry()
            const remaining = ttl !== undefined && start !== undefined && read + write > 0 ? ttl - Math.max(0, now() - start) / 1000 : undefined
            return countdown(remaining, ttl)
          })
          const color = () => {
            if (!process.env.NO_COLOR) {
              if (timer().state === "warning") return ctx.theme.status?.warning ?? ctx.theme.text.base
              if (timer().state === "cold") return ctx.theme.status?.error ?? ctx.theme.text.base
            }
            return ctx.theme.text.muted
          }
          const estimate = () => {
            const price = entry().input
            if (!price) return
            if (timer().state === "cold") return price.cold
            if (timer().state === "unknown") return price.hit + " / " + price.cold
            return price.hit
          }
          return <>
            <text fg={color()}>{timer().state === "unknown" ? entry().unknown ?? timer().text : timer().text}</text>
            <Show when={estimate()}>{(input) => <text fg={color()}>{"Input ≈ " + input()}</text>}</Show>
          </>
        }}
      </Show>
      <Show when={wakeup.state()} fallback={<text fg={ctx.theme.text.muted}>{wakeup.failed() ? "Auto-wakeup unavailable" : ""}</text>}>
        {(entry) => <text fg={entry().enabled ? ctx.theme.text.base : ctx.theme.text.muted}>
          {entry().enabled ? `Auto-wakeup: ${entry().max - entry().used}/${entry().max} left` : "Auto-wakeup off"}
        </text>}
      </Show>
    </box>
  )
}

function wakeupStatus(props: { ctx: Plugin.Context; sessionID: string }) {
  const { ctx } = props
  const wake = ctx.client.rpc(CacheWakeup)
  const [state, setState] = createSignal<WakeupStatus>()
  const [failed, setFailed] = createSignal(false)
  createEffect(on(() => props.sessionID, (sessionID) => {
    setState(undefined)
    let active = true
    onCleanup(() => { active = false })
    wake.status({ sessionID }).then((entry) => {
      if (!active) return
      setFailed(false)
      setState(entry as WakeupStatus)
    }, (error) => {
      if (!active) return
      console.error("cache-maxxing wakeup status failed", error)
      setFailed(true)
    })
  }))
  const stop = wake.events.on("changed", (event) => {
    if (event.data.sessionID === props.sessionID) setState(event.data as WakeupStatus)
  })
  onCleanup(stop)
  return { state, failed }
}

export default Plugin.define({
  id: "cache-maxxing",
  setup(ctx) {
    const variants = cacheVariants(ctx.options.copilotVariants)
    const stopSidebar = ctx.ui.slot({ append: "sidebar.content", render: (props) => <Sidebar ctx={ctx} sessionID={props.sessionID} variants={variants} /> })
    // The list is read when the command runs, so it always matches the model selected in the prompt.
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "cache-maxxing.variant",
          title: "Set cache variant",
          group: "Cache",
          palette: true,
          slash: { name: "cache" },
          enabled: () => ctx.ui.model.current()?.providerID === copilot,
          run: async () => {
            // Keep the reasoning variant (for example medium) and change only its cache part.
            const selected = ctx.ui.model.current()
            const current = selected?.variant
            const base = splitVariant(current, variants).base
            const available = new Set(ctx.ui.model.variant.list())
            const model = ctx.data.location.model.list(ctx.location ?? ctx.data.location.default())?.find((item) =>
              item.providerID === selected?.providerID && item.id === selected?.modelID)
            const route = model ? copilotCacheRoute(model.modelID, model.package) : undefined
            const fallback = route ? defaultRouteTTL[route] : undefined
            const options = [{
              title: base ?? (fallback ? `Model default (${fallback})` : "Model default"),
              value: "",
              description: fallback ? `No cache variant, provider default ${fallback}` : "No cache variant",
            }]
            for (const [cache, ttl] of variants) {
              const id = base ? base + "+" + cache : cache
              if (available.has(id)) options.push({ title: cache, value: id, description: ttl + " cache lifetime" })
            }
            if (options.length === 1) return ctx.ui.toast.show({ message: "This model has no cache variants", variant: "warning" })
            const choice = await ctx.ui.dialog.select({ title: "Cache variant", current: current ?? "", options })
            if (choice === undefined) return
            ctx.ui.model.variant.set(choice === "" ? base : choice)
          },
        },
      ],
      bindings: ["cache-maxxing.variant"],
    }))
    return stopSidebar
  },
})
