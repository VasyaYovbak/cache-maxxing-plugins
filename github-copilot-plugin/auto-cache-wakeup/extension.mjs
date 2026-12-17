import { mkdir, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { joinSession } from "@microsoft/copilot-sdk/extension"
import { checkpointExpiry, describe, exhausted, initialState, parseArgs, parseExpiry, resetState, wakeupDelay } from "./wakeup.mjs"

const source = "automation-cache-wakeup"
const stateDir = join(process.env.COPILOT_HOME || join(homedir(), ".copilot"), "cache-maxxing-wakeup")

let state = { enabled: false, used: 0 }
let last // { expiresAt, ttlMs, model }
let busy = false
let timer

const session = await joinSession({
  interaction: {
    commands: [{
      name: "auto-cache-wakeup",
      description: "Keep the prompt cache warm while idle: [N] wakeups (default 10), a window like 1h or 90m, or off",
      handler: async ({ args }) => {
        const parsed = parseArgs(args)
        if (parsed.kind === "error") {
          await session.log("Usage: /auto-cache-wakeup [N | 30m | 1h | off]. N is 1-50; a window is up to 8h.", { level: "warning" })
          return
        }
        if (parsed.kind === "off" || (parsed.kind === "toggle" && state.enabled)) {
          setState({ enabled: false, used: 0 })
          disarm()
        } else {
          setState(initialState(parsed.kind === "on" ? parsed : {}, Date.now()))
          if (!last) last = await historicalExpiry()
          arm()
        }
        await session.log(describe(state, Date.now()), { ephemeral: true })
      },
    }],
  },
})

const statePath = join(stateDir, `${session.sessionId}.json`)
await rm(statePath, { force: true }).catch(() => {})

session.on("assistant.turn_start", (event) => {
  if (!event.agentId) busy = true
})
session.on("session.idle", () => {
  busy = false
  arm()
})
session.on("assistant.usage", (event) => {
  if (event.agentId) return
  const expiresAt = parseExpiry(event.data?.cacheExpiresAt)
  if (expiresAt === undefined) return
  const ttlMs = last?.model === event.data.model ? last.ttlMs : undefined
  last = { expiresAt, ttlMs, model: event.data.model }
})
session.on("session.usage_checkpoint", (event) => {
  const found = checkpointExpiry([event], last?.model)
  if (found) last = found
})
session.on("user.message", (event) => {
  if (event.agentId || event.data?.source === source) return
  // You are back: start the budget over and wait for this turn's fresh cache.
  disarm()
  if (state.enabled) setState(resetState(state, Date.now()))
})

function arm() {
  disarm()
  if (busy || !last || exhausted(state, Date.now())) return
  const delay = wakeupDelay(last.expiresAt, Date.now(), last.ttlMs)
  if (delay === undefined) return
  timer = setTimeout(() => {
    wake().catch((error) => session.log(`Cache wakeup failed: ${error?.message ?? error}`, { level: "warning" }).catch(() => {}))
  }, delay)
}

function disarm() {
  clearTimeout(timer)
  timer = undefined
}

async function wake() {
  timer = undefined
  // A running turn refreshes the cache by itself and re-arms on idle.
  if (busy || exhausted(state, Date.now())) return
  setState({ ...state, used: state.used + 1 })
  busy = true
  await session.send({ prompt: "hi", displayPrompt: "hi (cache wakeup)", source })
}

async function historicalExpiry() {
  try {
    return checkpointExpiry(await session.getEvents())
  } catch {
    return undefined
  }
}

function setState(next) {
  state = next
  // The status line shows this; failures only hide the badge.
  mkdir(stateDir, { recursive: true })
    .then(() => writeFile(statePath, JSON.stringify({ ...state, updatedAt: Date.now() })))
    .catch(() => {})
}
