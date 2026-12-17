import { Rpc } from "@opencode/plugin/rpc"

export type WakeupStatus = {
  enabled: boolean
  max: number
  used: number
  refreshedAt?: number
  modelID?: string
  variant?: string
}

const sessionID = { type: "string" } as const
const wakeup = {
  enabled: { type: "boolean" },
  max: { type: "integer" },
  used: { type: "integer" },
  refreshedAt: { type: "number" },
  modelID: { type: "string" },
  variant: { type: "string" },
} as const

export const CacheWakeup = Rpc.define({
  id: "cache-maxxing-wakeup",
  methods: {
    status: {
      input: { type: "object", properties: { sessionID }, required: ["sessionID"], additionalProperties: false },
      output: { type: "object", properties: wakeup, required: ["enabled", "max", "used"], additionalProperties: false },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: { sessionID, ...wakeup },
        required: ["sessionID", "enabled", "max", "used"],
        additionalProperties: false,
      },
    },
  },
})
