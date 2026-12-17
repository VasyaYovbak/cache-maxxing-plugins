import { Rpc } from "@opencode/plugin/rpc"

const sessionID = { type: "string" }
const wakeup = {
  enabled: { type: "boolean" },
  max: { type: "integer" },
  used: { type: "integer" },
}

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
