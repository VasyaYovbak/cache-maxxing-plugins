import { Plugin } from "@opencode/plugin"
import { cacheRoute, cacheVariants, copilot, copilotCacheRoute, defaultRouteTTL, splitVariant, wakeupDefault, wakeupDelay, wakeupMax, withMessagesTTL } from "./cache.ts"
import { CacheWakeup } from "./rpc.ts"

type Variant = { id: string; settings?: unknown; headers?: Record<string, string>; body?: Record<string, any> }
type Wakeup = { enabled: boolean; max: number; used: number }

export default Plugin.define({
  id: "cache-maxxing",
  async setup(ctx) {
    const variants = cacheVariants(ctx.options.copilotVariants)
    if (variants.size === 0) return

    const routes = new Map<string, string>()
    await ctx.model.transform((editor) => {
      const providerPackage = editor.provider.get(copilot)?.provider.package
      for (const model of editor.list(copilot)) {
        const route = copilotCacheRoute(model.modelID, model.package ?? providerPackage)
        if (!route) continue
        routes.set(model.id, route)
        editor.update(copilot, model.id, (draft) => {
          const list = draft.variants as Variant[]
          // Reasoning variants from the catalog; each cache variant is also offered on top of them.
          const bases = list.filter((variant) => splitVariant(variant.id, variants).cache === undefined)
          for (const [id, ttl] of variants) {
            if (cacheRoute(ttl) !== route) continue
            addVariant(list, id, route, ttl)
            for (const base of bases) {
              addVariant(list, base.id + "+" + id, route, ttl, base)
            }
          }
        })
      }
    })

    if ([...variants.values()].some((ttl) => cacheRoute(ttl) === "messages")) {
      await ctx.session.hook("http.request", async (event) => {
        const ttl = variants.get(splitVariant(event.model.variant, variants).cache ?? "")
        if ((ttl === "5m" || ttl === "1h") && event.kind === "primary") event.request = await withMessagesTTL(event.request, ttl)
      }, { providerID: copilot })
    }

    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const registration = await ctx.rpc.register(CacheWakeup, {
      status: async (input) => read((input as { sessionID: string }).sessionID),
    })

    const read = async (sessionID: string): Promise<Wakeup> => {
      const state = await ctx.storage.get(`wakeup/${sessionID}`) as Partial<Wakeup> | undefined
      return { enabled: state?.enabled === true, max: state?.max ?? wakeupDefault, used: state?.used ?? 0 }
    }
    const write = async (sessionID: string, state: Wakeup) => {
      await ctx.storage.set(`wakeup/${sessionID}`, state)
      await registration.events.emit("changed", { sessionID, ...state })
    }
    const disarm = (sessionID: string) => {
      clearTimeout(timers.get(sessionID))
      timers.delete(sessionID)
    }
    const arm = async (sessionID: string, modelID: string, variant: string | undefined, startedAt: number) => {
      disarm(sessionID)
      const state = await read(sessionID)
      const cache = splitVariant(variant, variants).cache
      const route = routes.get(modelID)
      // Without a cache suffix the provider's default lifetime for the route applies.
      const ttl = cache !== undefined ? variants.get(cache) :
        route === "messages" ? defaultRouteTTL.messages : route === "responses" ? defaultRouteTTL.responses : undefined
      // A 12-hour read does not extend the clock, so waking it would only pay for a new write.
      if (!state.enabled || state.used >= state.max || ttl === undefined || ttl === "12h") return
      const delay = wakeupDelay(startedAt, ttl, Date.now())
      if (delay === undefined) return
      timers.set(sessionID, setTimeout(() => {
        wake(sessionID).catch((error) => console.error("cache-maxxing wakeup failed", error))
      }, delay))
    }
    const wake = async (sessionID: string) => {
      timers.delete(sessionID)
      const state = await read(sessionID)
      if (!state.enabled || state.used >= state.max) return
      await write(sessionID, { ...state, used: state.used + 1 })
      // Synthetic messages skip prompt hooks, so a wakeup does not reset the counter.
      await ctx.session.synthetic({ sessionID, text: "hi" })
    }

    await ctx.session.hook("http.request", (event) => {
      if (event.kind === "primary") return arm(event.sessionID, event.model.id, event.model.variant, Date.now())
    }, { providerID: copilot })

    await ctx.session.hook("prompt", async (event) => {
      const state = await read(event.sessionID)
      if (!state.enabled) return
      disarm(event.sessionID)
      if (state.used > 0) await write(event.sessionID, { ...state, used: 0 })
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "auto-cache-wakeup",
        description: "Keep the prompt cache alive while idle. Usage: /auto-cache-wakeup [N]; run again to turn off",
        execute: async ({ sessionID, prompt }) => {
          const state = await read(sessionID)
          if (state.enabled) {
            disarm(sessionID)
            await write(sessionID, { ...state, enabled: false, used: 0 })
            return
          }
          await write(sessionID, { enabled: true, max: wakeupMax(prompt.text), used: 0 })
          const last = (await ctx.session.context({ sessionID })).findLast((message) =>
            message.type === "assistant" && message.finish && !message.error && message.tokens)
          if (last?.type === "assistant") await arm(sessionID, last.model.id, last.model.variant, last.time.created)
        },
      })
    })

    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  },
})

function addVariant(list: Variant[], id: string, route: string, ttl: string, base?: Variant) {
  let variant = list.find((item) => item.id === id)
  if (!variant) {
    variant = { id }
    list.push(variant)
  }
  if (base) {
    // A combined variant keeps its reasoning settings and adds the cache request on top.
    variant.settings = structuredClone(base.settings)
    variant.headers = structuredClone(base.headers)
    variant.body = structuredClone(base.body)
  }
  // Native variant overlays reach both HTTP and WebSocket Responses calls.
  if (route === "responses") {
    variant.body = { ...variant.body, prompt_cache_options: { mode: "implicit", ...variant.body?.prompt_cache_options, ttl } }
  }
}
