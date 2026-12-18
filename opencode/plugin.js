import { Plugin } from "@opencode/plugin"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { claimed, coordinator, data, workerFor } from "./coordinator.js"
import {
  active, brief, editInput, exactReplacement, fileKey, isThirdPartyPath, leadFiles, leadPatchInput, mutations, PairError,
  projectContextRelPath, reviewerAgent, reviewerInspectTools, reviewerTools, reviewLimits, reviewVerdictMax, sameRoute,
  workerAgent, workerPatchFiles, workerTools,
} from "./policy.js"
import { leadPrompt, reviewerPromptText, workerPrompt } from "./prompts.js"
import { object, Pair, string } from "./rpc.js"
import { capShellOutput, dedupeReadResult, outputCache, resultText } from "./shaping.js"

const pairTools = new Set(["pair_outline", "pair_output", "pair_run", "pair_batch", "pair_quick_fix", "pair_delegate", "pair_fix", "pair_wait", "pair_status", "pair_accept", "pair_smart_fix", "pair_result", "pair_verify"])
const delegation = new Set(["subagent", "task", "workflow"])
const managed = (agent) => agent === workerAgent || agent === reviewerAgent
const json = (value) => ({ content: typeof value === "string" ? value : JSON.stringify(value) })
const deny = (message) => { throw new ToolError({ message }) }

function registerTool(editor, name, description, input, run) {
  editor.add({
    name, description, input, options: { codemode: false },
    async execute(args, tool) {
      try {
        return json(await run(args, tool))
      } catch (error) {
        if (error instanceof PairError) deny(error.message)
        throw error
      }
    },
  })
}

export default Plugin.define({
  id: "pair-mode",
  async setup(ctx) {
    const pair = coordinator(ctx)
    const grants = new Map()
    const fallbacks = new Map()
    const reviewCalls = new Map()
    const seenReads = new Map()
    const outputs = outputCache()
    const setEnabled = async (id, enabled) => {
      const view = await pair.setEnabled(id, enabled)
      if (!view.enabled) {
        outputs.clear(id)
        seenReads.delete(id)
      }
      return view
    }

    await ctx.agent.transform((editor) => {
      editor.update(reviewerAgent, (agent) => {
        agent.mode = "subagent"
        agent.hidden = true
        agent.description = "Pair Mode's independent read-only reviewer."
        agent.permissions = [...agent.permissions, ...["shell", "edit", "execute", "subagent", "external_directory"].map((action) => ({
          action, resource: "*", effect: "deny",
        }))]
      })
      editor.update(workerAgent, (agent) => {
        agent.mode = "subagent"
        agent.hidden = true
        agent.description = "Pair Mode's worker with scoped file edits and foreground checks."
        agent.permissions = [...agent.permissions, ...["execute", "subagent", "external_directory"].map((action) => ({
          action, resource: "*", effect: "deny",
        }))]
      })
    })

    await ctx.session.hook("context", async (event) => {
      const ledger = await pair.state()
      const root = ledger[event.sessionID]
      const task = workerFor(ledger, event.sessionID)
      if (task || managed(event.agent)) {
        const expectedAgent = task?.reviewOf ? reviewerAgent : workerAgent
        if (!task || !active(task) || event.agent !== expectedAgent || !sameRoute(event.model, task.route)) {
          throw new PairError("Pair worker is inactive or its agent/model does not match the assigned route.")
        }
        const allowed = task.reviewOf ? reviewerTools : workerTools
        for (const name of Object.keys(event.tools)) {
          if (!allowed.has(name)) delete event.tools[name]
        }
        event.system.push({
          type: "text",
          text: task.reviewOf ? reviewerPromptText(task.projectContext) : workerPrompt(task.note, task.projectContext),
        })
        return
      }
      delete event.tools.pair_block
      delete event.tools.pair_verdict
      const pending = root?.tasks.some(active) ?? false
      if (!root?.enabled && !pending) {
        for (const name of pairTools) delete event.tools[name]
        return
      }
      for (const name of delegation) delete event.tools[name]
      if (event.agent === "plan") {
        for (const name of pairTools) delete event.tools[name]
        return
      }
      for (const name of mutations) {
        if (!root.enabled || !["edit", "patch", "write"].includes(name)) delete event.tools[name]
      }
      if (root.enabled && !sameRoute(event.model, root.pinned.lead)) {
        throw new PairError(`The resolved Lead route (${event.model.providerID}/${event.model.id}${event.model.variant ? `#${event.model.variant}` : ""}) differs from the pinned route. Restore it or turn Pair Mode off.`)
      }
      if (!root.enabled) {
        for (const name of pairTools) {
          if (name !== "pair_status" && name !== "pair_wait") delete event.tools[name]
        }
      }
      event.system.push({
        type: "text",
        // Keep the Lead system prompt static across turns so prompt KV-cache hits survive
        // worker launches, joins, and limit changes.
        text: root.enabled ? leadPrompt(root.pinned.leadNote, pair.checkNames, root.pinned.defaultReview ?? "lead")
          : "Pair Mode is off. Existing workers may finish; do not delegate or edit their files. Report the outstanding work.",
      })
    })

    await ctx.tool.hook("execute.before", async (event) => {
      const ledger = await pair.state()
      const task = workerFor(ledger, event.sessionID)
      if (task?.reviewOf || event.agent === reviewerAgent) {
        if (!task?.reviewOf || !active(task) || event.agent !== reviewerAgent || !reviewerTools.has(event.tool)) {
          deny("Reviewers can only inspect files and submit a verdict.")
        }
        const budgetKey = `${task.id}:${task.attempts ?? 1}`
        if (event.tool === "pair_verdict") {
          reviewCalls.delete(budgetKey)
          return
        }
        if (reviewerInspectTools.has(event.tool)) {
          if (isThirdPartyPath(task.directory, event.input)) {
            deny("Third-party directories (.venv, node_modules, site-packages) are outside reviewer scope. Inspect project files and tests; note unverified external bindings as a limitation.")
          }
          const limit = (task.attempts ?? 1) > 1 ? reviewLimits.followup : reviewLimits.initial
          const count = reviewCalls.get(budgetKey) ?? 0
          if (count >= limit) {
            deny(`Reviewer inspection budget (${limit} calls) reached. Submit pair_verdict now with your findings and any unverified limitations.`)
          }
          if (reviewCalls.size >= 64) reviewCalls.delete(reviewCalls.keys().next().value)
          reviewCalls.set(budgetKey, count + 1)
        }
        return
      }
      if (task || event.agent === workerAgent) {
        if (!task || !active(task) || event.agent !== workerAgent || !workerTools.has(event.tool)) {
          deny("Pair workers can only use file tools and foreground shell on an active task.")
        }
        if (event.tool === "shell" && event.input?.background === true) {
          deny("Run Worker shell commands in the foreground so they finish before the task is handed back.")
        }
        if (!mutations.has(event.tool)) return
        if (task.blocker) deny("Report the blocker to the Lead before continuing.")
        const files = event.tool === "patch" ? workerPatchFiles(event.input) : [editInput(event.input).file]
        if (!files.length) deny("Worker patches can only add or update assigned files.")
        try {
          const native = data(await ctx.session.get({ sessionID: event.sessionID }))
          if (files.every((path) => task.paths.includes(fileKey(native.location.directory, path)))) return
        } catch { /* Treat invalid paths as outside the scope. */ }
        deny("The file is outside this Pair worker's write scope.")
      }

      const root = ledger[event.sessionID]
      const pending = root?.tasks.some(active)
      if (!root?.enabled && !pending) return
      if (delegation.has(event.tool)) deny("Use Pair Mode delegation, or turn off Pair and wait for its workers.")
      if (!mutations.has(event.tool) || event.agent === "plan") return
      if (!root.enabled) deny("Wait for previous Pair workers before editing.")
      const targets = leadFiles(event.tool, event.input)
      if (!targets.length) deny("Use a native edit, write or patch with explicit target paths.")
      const native = await pair.rootSession(event.sessionID)
      const latest = await pair.state()
      const record = latest[event.sessionID]
      pair.assertLead(record, native, event.agent)
      let files
      try { files = targets.map((path) => fileKey(native.location.directory, path)) }
      catch { deny("Every Lead target must be inside the current workspace.") }
      if (files.some((file) => claimed(latest, file))) deny("Wait for the Pair worker that owns this file.")

      const grant = grants.get(event.sessionID)
      if (grant && files.length === 1 && grant.file === files[0] && grant.agent === event.agent &&
        (event.tool === "edit" || event.tool === "patch")) {
        const owner = record.tasks.find((item) => item.id === grant.taskID)
        const input = event.tool === "patch" ? leadPatchInput(event.input) : editInput(event.input)
        const equivalent = (a, b) => a.replaceAll("\r\n", "\n") === b.replaceAll("\r\n", "\n")
        if (owner?.attempts === grant.attempts && owner.status !== "accepted" && exactReplacement(input) &&
          equivalent(grant.before, input.before) && equivalent(grant.after, input.after)) {
          grants.delete(event.sessionID)
          fallbacks.set(event.id, grant)
          return
        }
      }
      const contextDoc = (() => {
        try { return fileKey(native.location.directory, projectContextRelPath) }
        catch { return null }
      })()
      if (contextDoc && files.every((file) => file === contextDoc)) return
    })

    await ctx.tool.hook("execute.after", async (event) => {
      const grant = fallbacks.get(event.id)
      if (grant) {
        fallbacks.delete(event.id)
        if (event.status === "completed") await pair.fallbackApplied(event.sessionID, grant.taskID, grant.attempts)
      }
      if (event.status !== "completed" || !event.result) return
      if (event.tool === "pair_batch" || event.tool === "pair_accept") {
        // Never interrupt an incomplete/yielded batch. Queue a checkpoint at
        // a clean milestone even if the Lead has more work before going idle.
        let report
        try { report = JSON.parse(resultText(event.result)) } catch { return }
        if (report?.contextHint && (event.tool === "pair_accept" || report.ok === true)) {
          await pair.maybeCompactLead(event.sessionID)
        }
        return
      }
      if (event.agent === workerAgent) {
        if (event.tool === "shell") event.result = capShellOutput(event.result)
        else if (event.tool === "read") event.result = dedupeReadResult(seenReads, event.sessionID, event.input, event.result)
        return
      }
      if (event.agent === reviewerAgent) {
        if (event.tool === "read") event.result = dedupeReadResult(seenReads, event.sessionID, event.input, event.result)
        return
      }
      if (event.agent === "plan" || event.codemode || !["read", "shell", "grep", "glob"].includes(event.tool)) return
      const ledger = await pair.state()
      if (!ledger[event.sessionID]?.enabled) return
      const preview = outputs.compact(event)
      if (preview !== event.result) event.result = preview
      else if (event.tool === "read" && event.input?.offset == null && event.input?.limit == null) {
        event.result = dedupeReadResult(seenReads, event.sessionID, event.input, event.result)
      }
    })

    await ctx.permission.hook("evaluate", async (event) => {
      if (event.action !== "edit") return
      const ledger = await pair.state()
      const task = workerFor(ledger, event.sessionID)
      if (!task && !managed(event.agent)) {
        if (!ledger[event.sessionID]?.enabled || event.agent === "plan") return
        try {
          if (event.resources.length && event.resources.every((path) => !claimed(ledger, fileKey(ctx.location.directory, path)))) return
        } catch { /* Deny invalid native targets. */ }
        event.effect = "deny"
        event.message = "This edit targets a claimed file or a path outside the Pair workspace."
        return
      }
      try {
        if (task && active(task) && event.agent === workerAgent && event.resources.length &&
          event.resources.every((path) => task.paths.includes(fileKey(task.directory, path)))) return
      } catch { /* Deny invalid paths without changing native allow decisions for valid ones. */ }
      event.effect = "deny"
      event.message = "This edit is outside the active Pair worker's write scope."
    })

    await ctx.session.hook("prompt", (event) => {
      grants.delete(event.sessionID)
    })

    await ctx.session.hook("compaction", async (event) => {
      seenReads.delete(event.sessionID)
      const ledger = await pair.state()
      if (ledger[event.sessionID]?.enabled && Array.isArray(event.system)) {
        event.system.push({
          type: "text",
          text: "Pair Mode compaction: preserve architectural decisions, current milestone stage, accepted tasks, remaining open issues/blockers, verification/test results, and explicit user requirements.",
        })
      }
    })

    await ctx.session.hook("experimental.idle", async (event) => {
      if (event.background?.length) return
      await pair.maybeCompactLead(event.sessionID)
    })

    await ctx.tool.transform((editor) => {
      const files = { type: "array", items: string, maxItems: 24 }
      const checks = { type: "array", items: string, maxItems: 8 }
      const review = { type: "string", enum: ["lead", "auto", "independent"] }
      const effort = { type: "string", enum: ["auto", "low", "medium", "high", "max"] }
      const request_id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" }
      const task_key = { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,47}$" }
      registerTool(editor, "pair_verdict", "Submit one independent verdict concisely (target <1200 chars, max 2500). Cite evidence and a reproducer for any defect.", object({
        state: { type: "string", enum: ["pass", "changes", "blocked"] }, report: { type: "string", maxLength: reviewVerdictMax },
      }), (input, tool) => pair.verdict(tool, input))
      registerTool(editor, "pair_block", "Stop automatic fixes when a scope, decision or environment issue needs the Lead.", object({
        reason: { type: "string", enum: ["scope", "decision", "environment"] },
      }), (input, tool) => pair.block(tool, input.reason))
      const batchTask = object({
        task_key, files, inputs: files, objective: string, constraints: string, acceptance: string, checks, review, effort,
        after: { type: "array", items: task_key, maxItems: 12 },
        request_id, continue_from: string,
      }, ["task_key", "files", "objective", "constraints", "acceptance"])
      registerTool(editor, "pair_outline", "Local declaration index for 1–6 relative files. Optional query filters signatures by substring before ranking. Read actual source for behavior; this index can omit symbols.", object({
        files: { ...files, minItems: 1, maxItems: 6 }, query: { type: "string", maxLength: 160 },
      }, ["files"]), (input, tool) => pair.outline(input, tool))
      registerTool(editor, "pair_output", "Expand a recent Pair preview in this session without rerunning the tool. Use returned offset to continue. This is a snapshot, not current file state.", object({
        id: string, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 16000 },
      }, ["id"]), async (input, tool) => {
        const [root, ledger] = await Promise.all([pair.rootSession(tool.sessionID), pair.state()])
        pair.assertLead(ledger[tool.sessionID], root, tool.agent)
        return outputs.expand(tool.sessionID, input)
      })
      registerTool(editor, "pair_batch", "Run 1–12 tasks with after dependencies. Supply shared interfaces once for coupled modules. integration_checks runs named project suites once after all nodes succeed. Check ok and integration separately from individual acceptance.", object({
        batch_id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,32}$" },
        interfaces: string, integration_checks: checks,
        auto_accept: { type: "boolean" },
        stop_on_failure: { type: "boolean" },
        tasks: { type: "array", items: batchTask, minItems: 1, maxItems: 12 },
      }, ["tasks"]), (input, tool) => pair.batch(input, tool))
      registerTool(editor, "pair_run", "Implement, check, review and repair one contract. Default review is Lead review (lowest cost); set review=independent only for high-risk or large unfamiliar changes. Pass continue_from (prior task_id) to reuse a warm worker on sequential tasks touching the same files.", object({
        request_id, task_key, files, inputs: files, objective: string, constraints: string, acceptance: string, checks, review, effort, continue_from: string,
      }, ["request_id", "task_key", "files", "objective", "constraints", "acceptance"]), (input, tool) => pair.run(input, tool))
      registerTool(editor, "pair_quick_fix", "One known low-risk change on one file. Request auto_accept only for a trivial change with an operator-approved behavioral check.", object({
        task_key, file: string, spec: string, checks, request_id, effort, auto_accept: { type: "boolean" },
      }, ["task_key", "file", "spec"]), (input, tool) => pair.quick(input, tool))
      registerTool(editor, "pair_delegate", "Start an independent file-scoped worker asynchronously. Join using pair_wait (use any=true to wake as soon as the first parallel worker finishes).", object({
        task_key, files, spec: string, request_id, inputs: files, checks, review, effort, continue_from: string,
      }, ["task_key", "files", "spec"]), (input, tool) => pair.launch(input, tool, false))
      registerTool(editor, "pair_fix", "Send a narrower fix brief to the same worker only if fixesLeft > 0. For tiny tweaks, edit directly and use pair_accept(verify=true).", object({
        task_id: string, spec: string, review, effort,
      }, ["task_id", "spec"]), (input, tool) => pair.launch(input, tool, true))
      registerTool(editor, "pair_wait", "Join one task, all new tasks, or the first finished task (any=true, keeps Lead prompt cache warm during parallel runs). Runs checks, bounded repairs, optional independent review, and returns diffs.",
        object({ task_id: string, any: { type: "boolean" } }, []), (input, tool) => pair.join(input, tool))
      registerTool(editor, "pair_status", "Show slots and outstanding tasks. detail adds usage, metrics and history.",
        object({ detail: { type: "boolean" } }, []), (input, tool) => input.detail ? pair.status(tool.sessionID) : pair.compact(tool.sessionID))
      registerTool(editor, "pair_result", "Get a current receipt by task_id or request_id. detail expands the diff, inputs, timing and review evidence.",
        object({ task_id: string, request_id, detail: { type: "boolean" } }, []), (input, tool) => pair.result(tool.sessionID, input, tool))
      registerTool(editor, "pair_verify", "Refresh stale checks, or pass review='independent' to escalate a completed Lead-reviewed task to an independent DeepSeek reviewer on demand.",
        object({ task_id: string, brief: string, review: { type: "string", enum: ["independent"] } }, ["task_id"]), (input, tool) => pair.finish(input, tool, true))
      const acceptItem = object({
        task_id: string, revision: string, evidence: string, verify: { type: "boolean" },
      }, ["task_id"])
      registerTool(editor, "pair_accept", "Record Lead acceptance for one task (task_id + evidence) or multiple tasks at once (tasks array). Set verify=true to re-run configured checks and accept in one step after a direct Lead tweak.",
        object({
          task_id: string, revision: string, evidence: string, verify: { type: "boolean" },
          tasks: { type: "array", items: acceptItem, minItems: 1, maxItems: 16 },
        }, []), (input, tool) => pair.accept(tool.sessionID, tool.agent, input, false, tool))
      registerTool(editor, "pair_smart_fix", "Authorize one exact Lead edit in a worker's exhausted scope.", object({
        task_id: string, file: string, before: string, after: string, reason: string,
      }), async (input, tool) => {
        const [native, ledger, config] = await Promise.all([pair.rootSession(tool.sessionID), pair.state(), pair.prefs()])
        const root = ledger[tool.sessionID]
        pair.assertLead(root, native, tool.agent)
        const task = root.tasks.find((item) => item.id === input.task_id)
        const file = fileKey(native.location.directory, input.file)
        const reason = brief(input.reason, "Exception reason")
        if (!task?.created || active(task) || task.status === "accepted" || !task.paths.includes(file) || claimed(ledger, file)) {
          throw new PairError("Only an unclaimed file in an exhausted worker scope qualifies.")
        }
        const total = root.tasks.filter((item) => item.key === task.key).reduce((sum, item) => sum + item.attempts, 0)
        if (task.fixes < config.maxFixes && total < config.maxAttempts) throw new PairError("Use pair_fix while attempts remain.")
        const { before, after } = input
        if (!exactReplacement({ before, after })) throw new PairError("Supply the exact replacement.")
        grants.set(tool.sessionID, { agent: tool.agent, file, before, after, taskID: task.id, attempts: task.attempts })
        return `Authorized one exact edit. Reason: ${reason}. Review and rerun checks afterwards.`
      })
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "pair",
        description: "Pair Mode in this session: /pair on|off|status|prompts [lead|worker|reviewer]",
        async execute({ sessionID, prompt }) {
          const parts = prompt.text.trim().toLowerCase().split(/\s+/).filter(Boolean)
          const argument = parts[0] || "status"
          const report = async () => {
            if (argument === "prompts") {
              const role = parts[1]
              const roles = ["lead", "worker", "reviewer"]
              if (role && !roles.includes(role)) throw new PairError("Usage: /pair prompts [lead|worker|reviewer]")
              const info = await pair.prompts(sessionID)
              const header = `Pair Mode system prompts (${info.pinned ? "active pinned session" : "saved settings"} · defaultReview=${info.defaultReview})`
              const selected = role ? [role] : roles
              const sections = selected.map((name) => `### ${name[0].toUpperCase()}${name.slice(1)} (${info.prompts[name].length} chars)\n\`\`\`text\n${info.prompts[name]}\n\`\`\``)
              return `${header}\n\n${sections.join("\n\n")}`
            }
            if (!["on", "off", "status"].includes(argument)) throw new PairError("Usage: /pair on|off|status|prompts [role]")
            const view = argument === "status" ? await pair.status(sessionID) : await setEnabled(sessionID, argument === "on")
            const work = view.tasks.map((task) => `${task.key}: ${task.status}`).join(", ")
            return `Pair Mode ${view.enabled ? "on" : "off"}. Lead: ${view.lead || "unset"}; Next worker: ${view.worker || "unset"}.${work ? ` Tasks: ${work}.` : ""}`
          }
          let text
          try { text = await report() }
          catch (error) {
            if (!(error instanceof PairError)) throw error
            text = error.message
          }
          const description = argument === "prompts" ? "Pair Mode system prompts" : text
          await ctx.session.synthetic({ sessionID, text, description, resume: false })
        },
      })
    })

    const rpc = (run) => async (input, call) => {
      try { return await run(input) }
      catch (error) {
        if (error instanceof PairError || error?._tag === "SessionNotFoundError") {
          return call.error("rejected", error.message, { message: error.message })
        }
        throw error
      }
    }
    await ctx.rpc.register(Pair, {
      status: rpc(({ sessionID }) => pair.status(sessionID)),
      setEnabled: rpc(({ sessionID, enabled }) => setEnabled(sessionID, enabled)),
      settings: rpc(() => pair.preferences()),
      prompts: rpc(({ sessionID }) => pair.prompts(sessionID)),
      save: rpc((input) => pair.save(input)),
    })
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.inbox.cancelled", "session.inbox.enqueued"], signal })) {
        if (event.type === "session.inbox.enqueued") pair.userQueued(event.data)
        else await pair.cancelled(event.data)
      }
    })().catch((error) => {
      if (!signal.aborted) console.error("Pair inbox subscription stopped:", error.message)
    })
    return () => {
      controller.abort()
      pair.dispose()
    }
  },
})
