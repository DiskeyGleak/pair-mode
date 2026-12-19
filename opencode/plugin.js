import { Plugin } from "@opencode/plugin"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { Pair } from "./rpc.js"
import { setupPlugin } from "./setup.js"

export default Plugin.define({
  id: "pair-mode",
  setup(ctx) {
    return setupPlugin(ctx, { ToolError, Pair })
  },
})
