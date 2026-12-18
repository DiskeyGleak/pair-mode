import { Rpc } from "@opencode/plugin/rpc"

export const object = (properties, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})
export const string = { type: "string" }
const integer = { type: "integer" }
const boolean = { type: "boolean" }
const output = { type: "object" }
const errors = { rejected: object({ message: string }) }

export const Pair = Rpc.define({
  id: "pair-mode",
  methods: {
    status: { input: object({ sessionID: string }), output, errors },
    setEnabled: { input: object({ sessionID: string, enabled: boolean }), output, errors },
    settings: { input: object({}), output, errors },
    prompts: { input: object({ sessionID: string }, []), output, errors },
    save: {
      input: object({
        revision: integer,
        mode: { type: "string", enum: ["auto", "economy", "strict"] },
        defaultReview: { type: "string", enum: ["lead", "auto", "independent"] },
        adaptiveEffort: boolean,
        lead: string,
        worker: string,
        reviewer: string,
        leadNote: string,
        workerNote: string,
        maxParallel: integer,
        maxAttempts: integer,
        maxFixes: integer,
      }, ["revision", "mode", "lead", "worker", "leadNote", "workerNote", "maxParallel", "maxAttempts", "maxFixes"]),
      output,
      errors,
    },
  },
  events: {},
})
