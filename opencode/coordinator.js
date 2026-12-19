import {
  active, fileScope, leadCompactTokens, modelRef, PairError, sameRoute, settings,
} from "./policy.js"
import { checkVector, commands } from "./contract.js"
import { leadPrompt, reviewerPromptText, workerPrompt } from "./prompts.js"
import { symbolMap } from "./symbols.js"
import { lastInputUsage } from "./context.js"
import {
  boundedSet, busy, claimed, data, getRuntime, getWorkspaceQueues, readProjectContext,
  reserved, routeName, sameDirectory, sessionOf, summary, usage, workerFor, workerUsage,
} from "./ledger.js"
import { evaluateQuickAcceptance } from "./acceptance.js"
import { createLedgerStore } from "./store.js"
import { createYieldManager } from "./yield.js"
import { createRunner } from "./runner.js"
import { createVerifier } from "./verify.js"
import { createBatcher } from "./batch.js"

export { claimed, data, getWorkspaceQueues, sessionOf, workerFor }

export function coordinator(ctx) {
  const rt = getRuntime(ctx.location.directory)
  const store = createLedgerStore(ctx, rt)
  const project = Object.entries(ctx.options?.projects ?? {}).find(([path]) => sameDirectory(path, ctx.location.directory))?.[1]
  const catalog = commands({ ...ctx.options, ...project, checks: { ...ctx.options?.checks, ...project?.checks } })
  const vector = (task, name, opts) => {
    const files = name === "python-tests" && task.testInputs ? [...task.files, ...task.testInputs] : task.files
    return checkVector(name, catalog, files, task.directory, { ...opts, checks: task.checks })
  }
  const prefsKey = `settings-v1:${ctx.location.directory}`
  const state = store.read
  const prefs = async () => {
    const saved = await ctx.storage.get(prefsKey)
    if (!saved) return { ...settings(ctx.options), revision: 0 }
    return {
      ...settings({ defaultReview: "lead", reviewer: "", ...saved }),
      revision: Number.isSafeInteger(saved.revision) && saved.revision >= 0 ? saved.revision : 0,
    }
  }
  const session = async (id) => data(await ctx.session.get({ sessionID: id }))
  const models = async () => data(await ctx.model.list({ types: ["chat"] }))

  async function contextUsage(sessionID) {
    if (!ctx.session.context) return undefined
    try {
      return lastInputUsage(data(await ctx.session.context({ sessionID })))
    } catch { return undefined }
  }

  const compactingLeads = new Set()
  const lastCompact = new Map()
  async function maybeCompactLead(sessionID) {
    if (!ctx.session.compact || compactingLeads.has(sessionID)) return false
    compactingLeads.add(sessionID)
    try {
      const root = (await state())[sessionID]
      if (!root?.enabled || root.tasks.some(reserved)) return false
      const currentUsage = await contextUsage(sessionID)
      if (!currentUsage || currentUsage.tokens < leadCompactTokens) return false
      if (currentUsage.step != null && lastCompact.get(sessionID) === currentUsage.step) return false
      const current = (await state())[sessionID]
      if (!current?.enabled || current.tasks.some(reserved)) return false
      await ctx.session.compact({ sessionID })
      if (currentUsage.step != null) boundedSet(lastCompact, sessionID, currentUsage.step, 128)
      return true
    } catch {
      return false
    } finally {
      compactingLeads.delete(sessionID)
    }
  }

  async function leadContextHint(rootID) {
    const root = (await state())[rootID]
    if (!root || root.tasks.some(reserved)) return undefined
    const currentUsage = await contextUsage(rootID)
    if (!currentUsage || currentUsage.tokens < leadCompactTokens) return undefined
    return `Lead context is ~${Math.round(currentUsage.tokens / 1000)}K tokens. Pair can compact at a completed milestone or idle.`
  }

  async function rootSession(id) {
    if (typeof id !== "string" || !/^ses[a-zA-Z0-9_-]{1,125}$/.test(id)) throw new PairError("Invalid OpenCode session ID.")
    const root = await session(id)
    if (root.parentID || root.metadata?.pairModeWorker || !sameDirectory(root.location.directory, ctx.location.directory)) {
      throw new PairError("Pair Mode is available only in the root session's current location.")
    }
    return root
  }

  function routes(config, inventory) {
    // Validate routes at activation. Only the Lead owns a long-running root session.
    modelRef(config.worker, inventory, "Worker")
    if (config.reviewer) modelRef(config.reviewer, inventory, "Reviewer")
    return {
      lead: modelRef(config.lead, inventory, "Lead"),
      leadNote: config.leadNote,
      workerNote: config.workerNote,
      defaultReview: config.defaultReview ?? "lead",
    }
  }

  function assertLead(root, native, agent) {
    if (rt.toggling.has(native.id)) throw new PairError("Pair Mode is switching.")
    if (!root?.enabled) throw new PairError("Enable Pair Mode with /pair on first.")
    if (agent === "plan" || native.agent === "plan") throw new PairError("Leave OpenCode's Plan agent before implementing.")
    if (!sameRoute(native.model, root.pinned.lead)) {
      throw new PairError("The session model differs from the pinned Lead route. Restore it or turn Pair Mode off.")
    }
  }

  const yielder = createYieldManager(ctx)
  const runner = createRunner({
    ctx, rt, store, prefs, session, models, contextUsage, rootSession, assertLead, catalog, project,
  })

  function snapshot(root, config, native, joining) {
    const pinned = root?.enabled ? root.pinned : undefined
    const tasks = root?.tasks ?? []
    const current = tasks.filter(reserved)
    const jobs = tasks.filter((task) => !task.reviewOf)
    const reviewTasks = tasks.filter((task) => task.reviewOf)
    const completed = tasks.filter((task) => !reserved(task) && (!task.reviewOf || joining?.has(task.id)))
    const history = joining?.size ? completed.filter((task) => joining.has(task.id)) : completed.slice(-10).reverse()
    return {
      enabled: !!root?.enabled,
      busy: busy(native),
      lead: pinned ? routeName(pinned.lead) : config.lead,
      worker: config.worker,
      reviewer: config.reviewer || config.worker,
      defaultReview: (pinned ?? config).defaultReview ?? "lead",
      settingsChanged: !!pinned && (routeName(pinned.lead) !== config.lead ||
        (pinned.defaultReview ?? "lead") !== (config.defaultReview ?? "lead") ||
        pinned.leadNote !== config.leadNote || pinned.workerNote !== config.workerNote),
      tasks: [...current, ...history].map((task) => summary(task, tasks, config)),
      total: jobs.length, pending: current.length,
      slots: Math.max(0, config.maxParallel - tasks.filter(active).length),
      ready: jobs.filter((task) => task.status === "review").length,
      stats: {
        accepted: jobs.filter((task) => task.status === "accepted").length,
        firstPass: jobs.filter((task) => task.status === "accepted" && task.attempts === 1).length,
        fixes: jobs.reduce((n, task) => n + task.fixes, 0),
        reviews: reviewTasks.reduce((n, task) => n + (task.attempts ?? 1), 0),
        changesRequested: reviewTasks.reduce((n, task) => n + (task.changesCount ?? (task.verdict?.state === "changes" ? 1 : 0)), 0),
      },
      usage: { root: usage(native), workers: workerUsage(tasks) },
      checks: [...catalog.keys()],
    }
  }

  async function status(id, joining) {
    const [native, config] = await Promise.all([rootSession(id), prefs()])
    let root = (await state())[id]
    if (root?.tasks.some(active)) {
      if (joining) for (const task of root.tasks.filter(reserved)) joining.add(task.id)
      await runner.reconcile(root.tasks)
      root = (await state())[id]
    }
    return snapshot(root, config, native, joining)
  }

  const verifier = createVerifier({
    ctx, rt, store, prefs, session, models, rootSession, assertLead, catalog, project, vector,
    runner, statusFn: status, leadContextHint,
  })
  const batcher = createBatcher({
    state, prefs, rootSession, assertLead, catalog, project, runner, verifier, yielder,
    statusFn: status,
  })

  async function preferences() {
    const [config, inventory] = await Promise.all([prefs(), models()])
    return {
      ...config,
      directory: ctx.location.directory,
      models: inventory.filter((model) => model.enabled && model.capabilities.tools).map((model) => ({
        route: `${model.providerID}/${model.id}`,
        name: model.name,
        variants: model.variants.map((variant) => variant.id),
      })),
    }
  }

  async function save(input) {
    const config = settings(input)
    routes(config, await models())
    return rt.serial(async () => {
      const current = await prefs()
      if (current.revision !== input.revision) throw new PairError("Settings changed elsewhere. Reload before saving.")
      const next = { ...config, revision: current.revision + 1 }
      await ctx.storage.set(prefsKey, next)
      return next
    })
  }

  async function setEnabled(id, enabled) {
    if (rt.toggling.has(id)) throw new PairError("Pair Mode is already switching.")
    rt.toggling.add(id)
    try {
      await runner.reconcile((await state())[id]?.tasks ?? [])
      const [native, config, ledger] = await Promise.all([rootSession(id), prefs(), state()])
      const root = ledger[id] ?? { enabled: false, tasks: [] }
      if (root.enabled === enabled) return snapshot(root, config, native)
      if (busy(native)) throw new PairError("Wait until the root session is idle before changing Pair Mode.")
      if (enabled && root.tasks.some(reserved)) throw new PairError("Wait for previous Pair workers before re-enabling.")
      const commit = (patch) => store.mutate((latest, touch) => {
        latest[id] = { ...(latest[id] ?? root), ...patch }
        touch(id)
        return snapshot(latest[id], config, native)
      }, id)
      if (enabled) {
        const pinned = routes(config, await models())
        const previous = native.model ?? data(await ctx.model.default())
        if (!previous) throw new PairError("Select a working session model before enabling Pair Mode.")
        const { providerID, id: modelID, variant } = previous
        const previousModel = { providerID, id: modelID, ...(variant && variant !== "default" ? { variant } : {}) }
        await ctx.session.switchModel({ sessionID: id, model: pinned.lead })
        try {
          return await commit({ enabled: true, pinned, previousModel })
        } catch (error) {
          await ctx.session.switchModel({ sessionID: id, model: previousModel })
          throw error
        }
      } else {
        if (sameRoute(native.model, root.pinned.lead) && !sameRoute(native.model, root.previousModel)) {
          // A route that disappeared must not prevent leaving Pair Mode.
          const inventory = await models()
          const previous = inventory.find((model) => model.providerID === root.previousModel.providerID &&
            model.id === root.previousModel.id && model.enabled)
          if (previous && (!root.previousModel.variant || previous.variants.some((variant) => variant.id === root.previousModel.variant))) {
            await ctx.session.switchModel({ sessionID: id, model: root.previousModel })
          }
        }
        return await commit({ enabled: false })
      }
    } finally { rt.toggling.delete(id) }
  }

  async function run(input, tool, { onSettled } = {}) {
    tool.signal?.throwIfAborted?.()
    const startSeq = yielder.currentUserSeq(tool.sessionID)
    const { id, replay } = await runner.launch(input, tool, false)
    tool.signal?.throwIfAborted?.()
    const target = { task_id: id }
    const bgController = new AbortController()
    const bgTool = { ...tool, signal: bgController.signal }
    const work = (async () => {
      let receipt
      if (replay) {
        const existingTask = (await state())[tool.sessionID]?.tasks.find((t) => t.id === id)
        if (existingTask && (existingTask.status === "accepted" || existingTask.delivered)) {
          await runner.wait(tool.sessionID, bgController.signal, id, status)
          receipt = await verifier.result(tool.sessionID, target, bgTool)
        } else {
          receipt = await verifier.finish(target, bgTool)
        }
      } else {
        receipt = await verifier.finish(target, bgTool)
      }
      return onSettled ? onSettled(receipt) : receipt
    })()
    return yielder.awaitOrYield(
      tool.sessionID,
      tool.signal,
      bgController,
      work,
      async () => {
        const { pending, ready, slots } = await status(tool.sessionID)
        return {
          yieldedForUser: true,
          task_id: id,
          pending,
          ready,
          slots,
          note: "User sent a message while the worker continues in the background (not stopped). Answer the user now; Pair will wake you automatically when the worker finishes.",
        }
      },
      async (receipt, error) => {
        if (error) {
          await yielder.notifyBackground(tool.sessionID, `Background pair_run failed (${id})`, { task_id: id, error: error.message })
        } else {
          await yielder.notifyBackground(tool.sessionID, `Background pair_run finished (${receipt.key ?? id}: ${receipt.status})`, receipt)
        }
      },
      startSeq,
    )
  }

  async function quick(input, tool) {
    return run({ ...input, files: [input.file], _quick: true }, tool, {
      async onSettled(receipt) {
        // Both the operator's per-file check and the Lead's explicit opt-in
        // are necessary. Require affirmative execution evidence in receipt.results.
        const requiredCheck = project?.quickAccept?.[input.file]
        if (input.auto_accept === true) {
          const decision = evaluateQuickAcceptance({ receipt, file: input.file, requiredCheck })
          if (decision.eligible) {
            await verifier.accept(tool.sessionID, tool.agent, {
              task_id: receipt.id, revision: receipt.revision,
              evidence: decision.evidence,
            }, true)
            receipt.status = "accepted"
            receipt.automatic = true
          }
        }
        return receipt
      },
    })
  }

  async function join(input, tool) {
    tool.signal?.throwIfAborted?.()
    const startSeq = yielder.currentUserSeq(tool.sessionID)
    const root = (await state())[tool.sessionID]
    if (!root?.enabled) return runner.wait(tool.sessionID, tool.signal, input.task_id, status)
    const jobs = input.task_id ? [verifier.find(root, input)] : root.tasks.filter((task) =>
      !task.reviewOf && (active(task) || (task.startedAt && !task.delivered && task.status !== "accepted")))
    if (jobs.some((task) => task.reviewOf)) throw new PairError("Join the implementation task, not its reviewer.")
    if (!jobs.length) {
      const { pending, ready, slots } = await status(tool.sessionID)
      return { pending, ready, slots, tasks: [] }
    }
    const bgController = new AbortController()
    const bgTool = { ...tool, signal: bgController.signal }
    const work = (async () => {
      let targets = jobs
      if (input.any === true && !input.task_id && jobs.length > 1) {
        targets = await runner.waitAny(tool.sessionID, bgController.signal, jobs.map((job) => job.id), status)
      }
      // Run workers and read-only reviews concurrently; verify() serializes project checks.
      const tasks = await Promise.all(targets.map((job) => verifier.finish({ task_id: job.id }, bgTool)))
      const { pending, ready, slots } = await status(tool.sessionID)
      return { pending, ready, slots, tasks }
    })()
    return yielder.awaitOrYield(
      tool.sessionID,
      tool.signal,
      bgController,
      work,
      async () => {
        const { pending, ready, slots } = await status(tool.sessionID)
        return {
          yieldedForUser: true,
          pending,
          ready,
          slots,
          running: jobs.map((job) => job.key),
          note: "User sent a message while workers continue in the background (not stopped). Answer the user now; Pair will wake you automatically when they finish.",
        }
      },
      async (summaryRes, error) => {
        if (error) {
          await yielder.notifyBackground(tool.sessionID, "Background pair_wait failed", { error: error.message })
        } else {
          await yielder.notifyBackground(tool.sessionID, `Background Pair workers finished (${summaryRes.tasks.length} task(s))`, summaryRes)
        }
      },
      startSeq,
    )
  }

  async function outline(input, tool) {
    const root = await rootSession(tool.sessionID)
    assertLead((await state())[tool.sessionID], root, tool.agent)
    const paths = fileScope(root.location.directory, input.files)
    await runner.allowRead(tool, paths)
    const files = await Promise.all(input.files.map(async (file) => {
      const map = await symbolMap(root.location.directory, [file], { minimum: 0, query: input.query?.trim() })
      return map || `${file}: no index available; use read or grep.`
    }))
    return files.join("\n\n")
  }

  async function compact(id) {
    const { enabled, lead, worker, reviewer, defaultReview, pending, ready, slots, checks, settingsChanged } = await status(id)
    const tasks = (await state())[id]?.tasks ?? []
    const outstanding = tasks.filter((task) => !task.reviewOf && task.status !== "accepted")
    return {
      enabled, lead, worker, reviewer, defaultReview, pending, ready, slots, checks, settingsChanged,
      failed: outstanding.filter((task) => ["failed", "interrupted"].includes(task.status)).length,
      tasks: [...outstanding.filter(reserved), ...outstanding.filter((task) => !reserved(task)).slice(-10)]
        .map(({ id: taskId, key, status: taskStatus, blocker, peer }) => ({ id: taskId, key, status: taskStatus, blocker, peer: peer?.state })),
    }
  }

  async function promptSnapshot(sessionID) {
    const [config, ledger, projectContext] = await Promise.all([prefs(), state(), readProjectContext(ctx.location.directory)])
    const root = sessionID ? ledger[sessionID] : undefined
    const pinned = root?.enabled ? root.pinned : undefined
    const defaultReview = (pinned ?? config).defaultReview ?? "lead"
    const leadNote = pinned ? pinned.leadNote : config.leadNote
    const workerNote = pinned ? pinned.workerNote : config.workerNote
    const checks = [...catalog.keys()]
    return {
      pinned: !!pinned,
      defaultReview,
      checks,
      hasProjectContext: !!projectContext,
      prompts: {
        lead: leadPrompt(leadNote, checks, defaultReview),
        worker: workerPrompt(workerNote, projectContext),
        reviewer: reviewerPromptText(projectContext),
      },
    }
  }

  const wait = (id, signal, taskID) => runner.wait(id, signal, taskID, status)

  return {
    state: store.snapshotState, readState: store.read, taskContext: store.taskContext,
    prefs, preferences, save, status, setEnabled, launch: runner.launch, wait, accept: verifier.accept,
    rootSession, assertLead, run, quick, join, compact, result: verifier.result, verify: verifier.verify,
    finish: verifier.finish, verdict: verifier.verdict, cancelled: runner.cancelled, block: runner.block,
    batch: batcher.batch, userQueued: yielder.userQueued, maybeCompactLead, outline, dispose: yielder.dispose,
    prompts: promptSnapshot, checkNames: [...catalog.keys()],
  }
}
