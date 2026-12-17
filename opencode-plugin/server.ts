import { Plugin } from "@opencode/plugin"
import { cacheRoute, cacheVariants, copilot, copilotCacheRoute, defaultRouteTTL, sameVariant, splitVariant, ttlSeconds, wakeupDefault, wakeupDelay, wakeupMax, withMessagesTTL } from "./cache.ts"
import { CacheWakeup, type WakeupStatus } from "./rpc.ts"
import { applyWakeupRequest, makeWakeupRequest, wakeupHit, type WakeupRequest } from "./wakeup.ts"

type Variant = { id: string; settings?: unknown; headers?: Record<string, string>; body?: Record<string, any> }
type Wakeup = { enabled: boolean; max: number; used: number }
type PendingWakeup = {
  prompt: string
  modelID: string
  variant?: string
  replay: WakeupRequest
  signal: AbortSignal
  sent: boolean
}
type Snapshot = {
  controller: AbortController
  modelID: string
  variant?: string
  startedAt: number
  refreshedAt?: number
  replay?: WakeupRequest
  timer?: ReturnType<typeof setTimeout>
}

export default Plugin.define({
  id: "cache-maxxing",
  async setup(ctx) {
    const variants = cacheVariants(ctx.options.copilotVariants)
    if (variants.size === 0) return

    const routes = new Map<string, NonNullable<ReturnType<typeof copilotCacheRoute>>>()
    await ctx.model.transform((editor) => {
      const providerPackage = editor.provider.get(copilot)?.provider.package
      for (const model of editor.list(copilot)) {
        const route = copilotCacheRoute(String(model.modelID), model.package ?? providerPackage)
        if (!route) continue
        const modelID = String(model.id)
        routes.set(modelID, route)
        editor.update(copilot, modelID, (draft) => {
          const list = draft.variants as unknown as Variant[]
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

    const snapshots = new Map<string, Snapshot>()
    const pending = new Map<string, PendingWakeup>()
    const view = (sessionID: string, state: Wakeup): WakeupStatus => {
      const snapshot = snapshots.get(sessionID)
      return snapshot?.refreshedAt === undefined ? state : {
        ...state, refreshedAt: snapshot.refreshedAt, modelID: snapshot.modelID,
        ...(snapshot.variant === undefined ? {} : { variant: snapshot.variant }),
      }
    }
    const registration = await ctx.rpc.register(CacheWakeup, {
      status: async (input) => {
        const { sessionID } = input as { sessionID: string }
        return view(sessionID, await read(sessionID))
      },
    })
    const read = async (sessionID: string): Promise<Wakeup> => {
      const state = await ctx.storage.get(`wakeup/${sessionID}`) as Partial<Wakeup> | undefined
      return { enabled: state?.enabled === true, max: state?.max ?? wakeupDefault, used: state?.used ?? 0 }
    }
    const publish = async (sessionID: string, state: Wakeup) => {
      await registration.events.emit("changed", { sessionID, ...view(sessionID, state) })
    }
    const write = async (sessionID: string, state: Wakeup) => {
      await ctx.storage.set(`wakeup/${sessionID}`, state)
      await publish(sessionID, state)
    }
    const forget = (sessionID: string) => {
      const snapshot = snapshots.get(sessionID)
      if (!snapshot) return
      snapshots.delete(sessionID)
      clearTimeout(snapshot.timer)
      snapshot.controller.abort()
    }
    const arm = (sessionID: string, snapshot: Snapshot, state: Wakeup) => {
      if (snapshots.get(sessionID) !== snapshot || !snapshot.replay) return
      clearTimeout(snapshot.timer)
      const ttl = snapshot.replay.ttl
      const start = snapshot.refreshedAt ?? snapshot.startedAt
      const expires = start + ttlSeconds(ttl)! * 1000
      const delay = state.enabled && state.used < state.max ? wakeupDelay(start, ttl, Date.now()) : undefined
      snapshot.timer = setTimeout(() => {
        if (snapshots.get(sessionID) !== snapshot) return
        if (delay === undefined) return forget(sessionID)
        // If the session is still busy at expiry, cancel rather than wake a stale prefix later.
        snapshot.timer = setTimeout(() => {
          if (snapshots.get(sessionID) === snapshot) forget(sessionID)
        }, Math.max(0, expires - Date.now()))
        wake(sessionID, snapshot, expires).catch(() => {
          if (snapshots.get(sessionID) !== snapshot) return
          forget(sessionID)
          // Do not log request/response data or credentials.
          console.warn("cache-maxxing background wakeup failed")
        })
      }, delay ?? Math.max(0, expires - Date.now()))
    }
    const wake = async (sessionID: string, snapshot: Snapshot, expires: number) => {
      await ctx.session.wait({ sessionID })
      const [state, session] = await Promise.all([read(sessionID), ctx.session.get({ sessionID })])
      if (snapshots.get(sessionID) !== snapshot || Date.now() >= expires || !snapshot.replay) return
      if (!state.enabled || state.used >= state.max || pending.has(sessionID) || session.revert || session.time.archived ||
        session.outcome === "failed" || session.outcome === "interrupted" ||
        (session.model && (session.model.providerID !== copilot || session.model.id !== snapshot.modelID ||
          !sameVariant(session.model.variant, snapshot.variant)))) return
      const next = { ...state, used: state.used + 1 }
      await write(sessionID, next)
      if (snapshots.get(sessionID) !== snapshot || Date.now() >= expires) return
      clearTimeout(snapshot.timer)
      const startedAt = Date.now()
      const call: PendingWakeup = {
        prompt: `Cache wakeup: reply with OK. [${crypto.randomUUID()}]`,
        modelID: snapshot.modelID,
        variant: snapshot.variant,
        replay: snapshot.replay,
        signal: AbortSignal.any([snapshot.controller.signal, AbortSignal.timeout(20_000)]),
        sent: false,
      }
      pending.set(sessionID, call)
      let result: unknown
      try {
        result = await ctx.session.generate({ sessionID, prompt: call.prompt })
      } finally {
        pending.delete(sessionID)
      }
      if (snapshots.get(sessionID) !== snapshot) return
      if (!call.sent || !wakeupHit(result)) return forget(sessionID)
      snapshot.refreshedAt = startedAt
      arm(sessionID, snapshot, next)
      await publish(sessionID, next)
    }

    // Includes non-HTTP transports and provider/model changes: never wake an older HTTP prefix.
    await ctx.session.hook("model.request", (event) => {
      if (event.kind === "primary" || event.kind === "compaction") forget(event.sessionID)
    })
    await ctx.session.hook("http.request", async (event) => {
      if (event.kind === "generate") {
        const call = pending.get(event.sessionID)
        if (!call) return
        const request = await applyWakeupRequest(event.request, call.replay, call.prompt, call.signal)
        if (request) {
          if (event.model.providerID !== copilot || event.model.id !== call.modelID ||
            !sameVariant(event.model.variant, call.variant)) throw new Error("Cache wakeup model changed")
          event.request = request
          call.sent = true
        }
        return
      }
      if (event.kind !== "primary" || event.model.providerID !== copilot) return
      const configured = variants.get(splitVariant(event.model.variant, variants).cache ?? "")
      if (configured === "5m" || configured === "1h") event.request = await withMessagesTTL(event.request, configured)
      forget(event.sessionID)
      const route = routes.get(event.model.id)
      if (!route) return
      const ttl = configured ?? defaultRouteTTL[route]
      if (ttl === "12h") return
      const snapshot: Snapshot = {
        controller: new AbortController(), modelID: event.model.id, variant: event.model.variant, startedAt: Date.now(),
      }
      snapshots.set(event.sessionID, snapshot)
      const replay = await makeWakeupRequest(event.request, route, ttl).catch(() => undefined)
      if (snapshots.get(event.sessionID) !== snapshot) return
      if (!replay) return forget(event.sessionID)
      snapshot.replay = replay
      arm(event.sessionID, snapshot, await read(event.sessionID))
    })

    await ctx.session.hook("prompt", async (event) => {
      forget(event.sessionID)
      const state = await read(event.sessionID)
      if (state.enabled && state.used > 0) await write(event.sessionID, { ...state, used: 0 })
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "auto-cache-wakeup",
        description: "Keep the prompt cache alive while idle. Usage: /auto-cache-wakeup [N]; run again to turn off",
        execute: async ({ sessionID, prompt }) => {
          const state = await read(sessionID)
          if (state.enabled) {
            forget(sessionID)
            await write(sessionID, { ...state, enabled: false, used: 0 })
            return
          }
          const next = { enabled: true, max: wakeupMax(prompt.text), used: 0 }
          await write(sessionID, next)
          const snapshot = snapshots.get(sessionID)
          if (snapshot) arm(sessionID, snapshot, next)
        },
      })
    })

    return () => {
      for (const sessionID of snapshots.keys()) forget(sessionID)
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
