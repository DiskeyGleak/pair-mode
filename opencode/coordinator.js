import { randomUUID } from "node:crypto"
import { open } from "node:fs/promises"
import { relative } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import {
  active, brief, fileKey, fileScope, leadCompactTokens, modelRef, PairError,
  projectContextRelPath, resolveWorkerRoute, reviewerAgent, reviewVerdictMax, sameRoute,
  settings, warmReuseMaxTokens, workerAgent, workerCompactTokens,
} from "./policy.js"
import { checkVector, commands, contract, digest, revisions, runCheck } from "./contract.js"
import { capture, captureReview, changes, forget, originalBrief, requiresReview, reviewDelta } from "./changes.js"
import { leadPrompt, reviewerPromptText, workerPrompt } from "./prompts.js"
import { symbolMap } from "./symbols.js"
import { lastInputUsage } from "./context.js"

const ledgerKey = "sessions-v1"
// Hot reload can leave an executor from the previous registration in flight.
const runtimeKey = Symbol.for("pair-mode.opencode.coordinator")
const runtime = globalThis[runtimeKey] ??= { launches: new Map(), tail: Promise.resolve() }
const { launches } = runtime
const checking = runtime.checking ??= new Set()
const toggling = runtime.toggling ??= new Set()
runtime.checkTail ??= Promise.resolve()
const checkOutputs = runtime.checkOutputs ??= new Map()

function serial(job) {
  const result = runtime.tail.then(job)
  runtime.tail = result.catch(() => {})
  return result
}

function checkSerial(job) {
  const result = runtime.checkTail.then(job)
  runtime.checkTail = result.catch(() => {})
  return result
}

export const data = (response) => response && Object.hasOwn(response, "data") ? response.data : response
export const sessionOf = (task) => task.sessionID ?? task.id
const busy = (session) => (session.time.busy ?? 0) > (session.time.idle ?? 0)
const sameDirectory = (a, b) => relative(a, b) === ""
const allTasks = (ledger) => Object.values(ledger).flatMap((root) => root.tasks)
const taskById = (ledger, id) => allTasks(ledger).find((task) => task.id === id)
export const workerFor = (ledger, sessionID) => {
  const matches = allTasks(ledger).filter((task) => sessionOf(task) === sessionID)
  return matches.find(active) ?? matches.findLast((task) => !task.superseded) ?? matches.at(-1)
}
const reserved = (task) => active(task) || checking.has(task.id)
const scope = (task) => [...task.paths, ...(task.readPaths ?? [])]
const conflicts = (other, task) => other.paths.some((path) => scope(task).includes(path)) ||
  task.paths.some((path) => scope(other).includes(path))
export const claimed = (ledger, file) => allTasks(ledger).find((task) => reserved(task) && scope(task).includes(file))
const routeName = (model) => `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
const sameModel = (a, b) => a.providerID === b.providerID && a.id === b.id
const missing = (error) => error?.status === 404 || error?.response?.status === 404 ||
  error?.type === "session.not-found" || error?._tag === "SessionNotFoundError"

function budget(task, tasks, config) {
  const used = tasks.reduce((sum, item) => sum + (item.key === task.key ? item.attempts : 0), 0)
  const attemptsLeft = Math.max(0, config.maxAttempts - used)
  return { attemptsLeft, fixesLeft: Math.max(0, Math.min(config.maxFixes - task.fixes, attemptsLeft)) }
}

function summary(task, tasks, config) {
  const { id, key, attempts, fixes, status, files, route, verification, request } = task
  return {
    id, key, status: checking.has(id) ? "checking" : status, attempts, fixes,
    fileCount: files.length, worker: route ? routeName(route) : null,
    verification: verification?.state ?? "unverified",
    ...(status === "review" && task.revision ? { revision: task.revision } : {}),
    ...(request ? { request } : {}),
    ...(task.blocker ? { blocker: task.blocker } : {}),
    ...(task.reviewOf ? { reviewing: task.reviewOf } : {}),
    ...(task.needsReview ? { peer: task.peer?.state ?? "pending" } : {}),
    ...(task.continuedFrom ? { continuedFrom: task.continuedFrom } : {}),
    ...(!task.reviewOf && status !== "accepted" && tasks && config ? budget(task, tasks, config) : {}),
  }
}

function usage(session) {
  return { cost: session.cost ?? null, tokens: session.tokens ?? null }
}

function workerUsage(tasks) {
  // Deduplicate by underlying OpenCode session so warm-continued tasks never
  // double-count cumulative session tokens or USD cost.
  const latestBySession = new Map()
  for (const task of tasks) latestBySession.set(sessionOf(task), task)
  const unique = [...latestBySession.values()]
  const known = unique.filter((task) => task.tokens)
  const sum = (get) => known.reduce((total, task) => total + get(task.tokens), 0)
  return {
    workers: unique.length, reported: known.length,
    cost: unique.every((task) => Number.isFinite(task.cost)) ? unique.reduce((n, task) => n + task.cost, 0) : null,
    tokens: !known.length ? null : {
      input: sum((t) => t.input), output: sum((t) => t.output), reasoning: sum((t) => t.reasoning),
      cache: { read: sum((t) => t.cache.read), write: sum((t) => t.cache.write) },
    },
  }
}

function formatChecks(results) {
  if (!results?.length) return "none"
  return results.map(({ name, code }) => `${name}=${code === 0 ? "pass" : `exit(${code})`}`).join(", ")
}

function formatReviewDelta(delta) {
  if (delta.mode === "unavailable") {
    return `Baseline diff unavailable. Inspect the declared files directly with read: ${JSON.stringify(delta.files)}.`
  }
  if (delta.mode === "inline") {
    const label = delta.incremental ? "Incremental diff since last review:" : "Working-tree diff:"
    return delta.diff ? `${label}\n\`\`\`diff\n${delta.diff}\n\`\`\`` : `${label}\n(no changes in writable files)`
  }
  const label = delta.incremental
    ? "Changed files since last review (large diff omitted; use read with offset/limit on listed ranges):"
    : "Changed files (large diff omitted; use read with offset/limit on listed ranges):"
  const lines = delta.files.map((item) => {
    if (item.unavailable) return `- ${item.file}: diff unavailable (inspect directly)`
    const tag = item.created ? " (new)" : item.deleted ? " (deleted)" : ""
    const ranges = item.ranges?.length ? ` [${item.ranges.join(", ")}]` : ""
    return `- ${item.file}: +${item.added} -${item.removed}${tag}${ranges}`
  })
  return `${label}\n${lines.join("\n") || "(no changes)"}`
}

async function readProjectContext(directory) {
  let handle
  try {
    const path = fileKey(directory, projectContextRelPath)
    handle = await open(path, "r")
    const { size } = await handle.stat()
    if (!size || size > 512 * 1024) return ""
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buffer)
    if (bytesRead !== size || buffer.includes(0)) return ""
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer).trim()
  } catch {
    return ""
  } finally {
    await handle?.close()
  }
}

const docOnlyExt = /\.(?:md|mdx|txt|rst|json|toml|ya?ml|ini|cfg|conf|env\.example|gitignore|gitattributes|editorconfig|csv)$/i
function isDocOnlyChange(files) {
  return files.length > 0 && files.every((item) => {
    const name = typeof item === "string" ? item : item?.file
    return typeof name === "string" && (docOnlyExt.test(name) || name === projectContextRelPath)
  })
}

function hasActualChange(receipt) {
  const files = receipt.changes?.files
  if (!Array.isArray(files) || !files.length) return false
  return files.some((f) => f.unavailable || f.created || f.deleted || (f.added ?? 0) > 0 || (f.removed ?? 0) > 0)
}

function hasBehavioralCheck(receipt) {
  if (receipt.verification !== "verified") return false
  const executed = (receipt.results ?? []).map((item) => item.name)
  const names = executed.length ? executed : (receipt.checks ?? [])
  return names.some((name) => name !== "python-syntax")
}

export function coordinator(ctx) {
  const project = Object.entries(ctx.options?.projects ?? {}).find(([path]) => sameDirectory(path, ctx.location.directory))?.[1]
  const catalog = commands({ ...ctx.options, ...project, checks: { ...ctx.options?.checks, ...project?.checks } })
  const vector = (task, name, opts) => checkVector(name, catalog, task.files, task.directory, { ...opts, checks: task.checks })
  const prefsKey = `settings-v1:${ctx.location.directory}`
  const state = async () => (await ctx.storage.get(ledgerKey)) ?? {}
  const prefs = async () => {
    const saved = await ctx.storage.get(prefsKey)
    if (!saved) return { ...settings(ctx.options), revision: 0 }
    const { mode: _legacyMode, adaptiveEffort: _legacyEffort, ...rest } = saved
    return { defaultReview: "lead", reviewer: "", ...rest }
  }
  const userWaiters = new Map()
  const bgControllers = new Set()

  function userQueued(event) {
    if (!event?.sessionID || event.item?.type !== "user") return
    const waiters = userWaiters.get(event.sessionID)
    if (!waiters?.size) return
    userWaiters.delete(event.sessionID)
    for (const wake of waiters) wake()
  }

  function dispose() {
    for (const ctrl of bgControllers) ctrl.abort()
    bgControllers.clear()
    userWaiters.clear()
  }

  async function notifyBackground(rootID, description, payload) {
    if (!ctx.session.synthetic) return
    try {
      await ctx.session.synthetic({
        sessionID: rootID,
        text: `${description}\n${JSON.stringify(payload)}`,
        description,
        resume: true,
      })
    } catch {
      // Session may have been closed or removed while background work finished.
    }
  }

  async function awaitOrYield(rootID, toolSignal, bgController, workPromise, onYield, onBackgroundDone) {
    let yielded = false
    let wakeUser
    const userPromise = new Promise((resolve) => {
      wakeUser = () => {
        yielded = true
        resolve({ __yieldedForUser: true })
      }
    })
    let set = userWaiters.get(rootID)
    if (!set) {
      set = new Set()
      userWaiters.set(rootID, set)
    }
    set.add(wakeUser)

    const onToolAbort = () => {
      if (!yielded) bgController.abort()
    }
    toolSignal?.addEventListener?.("abort", onToolAbort, { once: true })

    bgControllers.add(bgController)
    const tracked = workPromise
      .then((value) => {
        bgControllers.delete(bgController)
        if (yielded && !bgController.signal.aborted && onBackgroundDone) {
          void onBackgroundDone(value, null)
        }
        return { __yieldedForUser: false, value }
      })
      .catch((error) => {
        bgControllers.delete(bgController)
        if (yielded) {
          if (!bgController.signal.aborted && onBackgroundDone) {
            void onBackgroundDone(null, error)
          }
          return { __yieldedForUser: true }
        }
        throw error
      })

    try {
      const outcome = await Promise.race([tracked, userPromise])
      if (outcome.__yieldedForUser) {
        toolSignal?.removeEventListener?.("abort", onToolAbort)
        return await onYield()
      }
      return outcome.value
    } finally {
      toolSignal?.removeEventListener?.("abort", onToolAbort)
      const current = userWaiters.get(rootID)
      if (current) {
        current.delete(wakeUser)
        if (!current.size) userWaiters.delete(rootID)
      }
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
      const usage = await contextUsage(sessionID)
      if (!usage || usage.tokens < leadCompactTokens) return false
      if (usage.step != null && lastCompact.get(sessionID) === usage.step) return false
      const current = (await state())[sessionID]
      if (!current?.enabled || current.tasks.some(reserved)) return false
      await ctx.session.compact({ sessionID })
      if (usage.step != null) {
        if (lastCompact.size >= 128) lastCompact.delete(lastCompact.keys().next().value)
        lastCompact.set(sessionID, usage.step)
      }
      return true
    } catch {
      return false
    } finally {
      compactingLeads.delete(sessionID)
    }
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
    return serial(async () => {
      const current = await prefs()
      if (current.revision !== input.revision) throw new PairError("Settings changed elsewhere. Reload before saving.")
      const next = { ...config, revision: current.revision + 1 }
      await ctx.storage.set(prefsKey, next)
      return next
    })
  }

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

  // Native reads can wait on another location. Never hold the ledger writer
  // while waiting on them; compare the exact attempt again at commit.
  async function reconcile(tasks) {
    const updates = await Promise.all(tasks.filter((task) => active(task) && !launches.has(task.id)).map(async (task) => {
      let native
      try {
        native = await session(sessionOf(task))
      } catch (error) {
        if (!missing(error)) throw error
      }
      if (native && busy(native)) {
        if (task.status !== "running" || !task.created) return { task, patch: { status: "running", created: true } }
        return
      }
      const ended = native && native.time.idle !== undefined && native.time.idle > (task.previousIdle ?? 0)
      // prompt() acknowledges queue admission, not execution. A fresh idle
      // session is not evidence that an admitted prompt was interrupted.
      if (native && !ended && task.status === "queued") return
      const status = ended && native.outcome === "succeeded" ? "review" : ended && native.outcome === "failed" ? "failed" : "interrupted"
      const patch = { status, ...(native ? usage(native) : {}) }
      if (status === "review" && task.reviewOf) {
        patch.status = "reviewed"
      } else if (status === "review") {
        try {
          const rev = await revisions(task)
          patch.revision = rev.combined
          patch.outputRevision = rev.files
          patch.needsReview = await requiresReview(task)
        }
        catch { patch.verification = { state: "stale" } }
      }
      return { task, patch }
    }))
    if (!updates.some(Boolean)) return
    await serial(async () => {
      const ledger = await state()
      for (const { task, patch } of updates.filter(Boolean)) {
        const latest = taskById(ledger, task.id)
        if (latest?.attempts !== task.attempts || latest.status !== task.status || launches.has(task.id)) continue
        Object.assign(latest, patch)
        if (latest.reviewOf && !active(latest)) {
          const owner = taskById(ledger, latest.reviewOf)
          if (owner?.reviewID === latest.id && owner.revision === latest.targetRevision) {
            owner.peer = latest.status === "reviewed" && latest.verdict ? latest.verdict : { state: "incomplete" }
          }
        }
      }
      await ctx.storage.set(ledgerKey, ledger)
    })
  }

  async function cancelled({ sessionID, inboxID }) {
    if (!sessionID.startsWith("ses_pair")) return
    await serial(async () => {
      const ledger = await state()
      const task = workerFor(ledger, sessionID)
      if (!task || !active(task) || task.messageID !== inboxID) return
      task.status = "interrupted"
      if (task.reviewOf) {
        const owner = taskById(ledger, task.reviewOf)
        if (owner?.reviewID === task.id) owner.peer = { state: "incomplete" }
      }
      await ctx.storage.set(ledgerKey, ledger)
    })
  }

  async function status(id, joining) {
    const [native, config] = await Promise.all([rootSession(id), prefs()])
    let root = (await state())[id]
    if (root?.tasks.some(active)) {
      if (joining) for (const task of root.tasks.filter(reserved)) joining.add(task.id)
      await reconcile(root.tasks)
      root = (await state())[id]
    }
    return snapshot(root, config, native, joining)
  }

  async function setEnabled(id, enabled) {
    if (toggling.has(id)) throw new PairError("Pair Mode is already switching.")
    toggling.add(id)
    try {
      await reconcile((await state())[id]?.tasks ?? [])
      const [native, config, ledger] = await Promise.all([rootSession(id), prefs(), state()])
      const root = ledger[id] ?? { enabled: false, tasks: [] }
      if (root.enabled === enabled) return snapshot(root, config, native)
      if (busy(native)) throw new PairError("Wait until the root session is idle before changing Pair Mode.")
      if (enabled && root.tasks.some(reserved)) throw new PairError("Wait for previous Pair workers before re-enabling.")
      const commit = (patch) => serial(async () => {
        const latest = await state()
        latest[id] = { ...(latest[id] ?? root), ...patch }
        await ctx.storage.set(ledgerKey, latest)
        return snapshot(latest[id], config, native)
      })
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
    } finally { toggling.delete(id) }
  }

  function assertLead(root, native, agent) {
    if (toggling.has(native.id)) throw new PairError("Pair Mode is switching.")
    if (!root?.enabled) throw new PairError("Enable Pair Mode with /pair on first.")
    if (agent === "plan" || native.agent === "plan") throw new PairError("Leave OpenCode's Plan agent before implementing.")
    if (!sameRoute(native.model, root.pinned.lead)) {
      throw new PairError("The session model differs from the pinned Lead route. Restore it or turn Pair Mode off.")
    }
  }

  async function launch(input, tool, fix) {
    const parentID = tool.sessionID
    const [root, before, currentPrefs] = await Promise.all([rootSession(parentID), state(), prefs()])
    const selected = before[parentID]
    assertLead(selected, root, tool.agent)
    const defaultReview = selected.pinned?.defaultReview ?? currentPrefs.defaultReview ?? "lead"
    const plan = fix ? null : contract(input, root.location.directory, catalog, project?.checkFor, defaultReview)
    const spec = fix ? brief(input.spec, "Failing check and fix brief") : plan.spec
    const original = fix && selected.tasks.find((item) => item.id === input.task_id)
    if (fix && (!original || original.reviewOf)) throw new PairError("Select an implementation worker from this session.")
    if (fix && input.review !== undefined && !["lead", "auto", "independent"].includes(input.review)) {
      throw new PairError("Invalid review policy.")
    }
    if (input.effort !== undefined && !["auto", "low", "medium", "high", "max"].includes(input.effort)) {
      throw new PairError("Invalid effort level. Use auto, low, medium, high or max.")
    }
    const replay = (tasks) => {
      if (!plan?.fields.request) return
      const task = tasks.find((item) => item.request === plan.fields.request)
      if (task && task.fingerprint !== plan.fields.fingerprint) throw new PairError("Request ID already belongs to a different contract.")
      if (task) return { id: task.id, replay: true }
    }
    const prior = replay(selected.tasks)
    if (prior) return prior
    const target = original || plan.fields
    await reconcile(allTasks(before).filter((task) => active(task) &&
      (selected.tasks.includes(task) || task.paths.some((path) => scope(target).includes(path)) ||
        scope(task).some((path) => target.paths.includes(path)))))
    const source = { type: "tool", messageID: tool.messageID, id: tool.id }
    await ctx.permission.assert({ sessionID: parentID, agent: tool.agent, source, action: "subagent", resources: [workerAgent], save: [workerAgent] })
    if (!fix) await allowRead(tool, plan.fields.paths)
    const warmCandidate = !fix && input.continue_from
      ? selected.tasks.find((item) => item.id === input.continue_from && !item.reviewOf && item.created && !item.superseded)
      : null
    const [inventory, native, child, warmSession, warmUsage, projectContext] = await Promise.all([
      models(),
      rootSession(parentID),
      original ? session(sessionOf(original)) : null,
      warmCandidate ? session(sessionOf(warmCandidate)).catch(() => null) : null,
      warmCandidate ? contextUsage(sessionOf(warmCandidate)) : undefined,
      !fix ? readProjectContext(root.location.directory) : "",
    ])
    modelRef(routeName(selected.pinned.lead), inventory, "Lead")
    const task = await serial(async () => {
      tool.signal.throwIfAborted()
      const [ledger, config] = await Promise.all([state(), prefs()])
      const record = ledger[parentID]
      assertLead(record, native, tool.agent)
      const tasks = record.tasks
      const repeated = replay(tasks)
      if (repeated) return repeated
      // Resolve after permission prompts, in the same serialized section as save().
      const workerRoute = resolveWorkerRoute(config, inventory, { effort: input.effort, quick: !!input._quick, fix })
      const existing = fix ? tasks.find((item) => item.id === input.task_id) : undefined
      if (fix && !existing) throw new PairError("Select a worker from this session.")
      if (existing && (!sameModel(existing.route, workerRoute) || existing.note !== record.pinned.workerNote)) {
        throw new PairError("Worker route or instructions changed. Start a new task instead of continuing the old worker.")
      }
      const { key, files, paths, inputs, readPaths = [] } = existing ?? plan.fields
      if (existing && (reserved(existing) || existing.status === "accepted" || existing.superseded || !existing.created ||
        existing.attempts !== original.attempts || (input.attempt !== undefined && existing.attempts !== input.attempt))) {
        throw new PairError("Only a finished, unaccepted native worker can be asked for a fix.")
      }
      if ((existing && !sameDirectory(existing.directory, native.location.directory)) ||
        fileScope(native.location.directory, files).some((path, i) => path !== paths[i]) ||
        (inputs?.length && fileScope(native.location.directory, inputs).some((path, i) => path !== readPaths[i]))) {
        throw new PairError("The original worker's filesystem scope changed. Start a newly scoped task.")
      }
      const overlap = paths.map((path) => claimed(ledger, path)).find(Boolean) ??
        allTasks(ledger).find((item) => reserved(item) && item.paths.some((path) => readPaths.includes(path)))
      if (overlap) throw new PairError(`Files overlap with ${overlap.key}. Wait for that worker.`)
      if (tasks.filter(active).length >= config.maxParallel) throw new PairError("No free slots. Join one task with pair_wait(task_id) before launching more.")
      const left = budget(existing ?? { key, fixes: 0 }, tasks, config)
      if (!left.attemptsLeft) {
        throw new PairError(`Attempt budget exhausted for ${key} (${config.maxAttempts}/${config.maxAttempts} including initial runs). Stop retrying and resolve with the Lead.`)
      }
      if (existing && !left.fixesLeft) throw new PairError(`Fix budget exhausted for ${key}: ${existing.fixes}/${config.maxFixes} repair rounds used, including automatic fixes. Do not retry pair_fix. Inspect pair_result; make a scoped Lead correction and pair_verify, or report the blocker.`)

      // Optional warm-worker continuation across sequential related tasks when context is still lean.
      const warmPrior = !existing && warmCandidate
        ? tasks.find((item) => item.id === warmCandidate.id && !item.superseded && !reserved(item))
        : null
      const warmSid = warmPrior ? sessionOf(warmPrior) : null
      const canContinue = !!(warmPrior && warmSession && !busy(warmSession) &&
        warmSession.parentID === parentID &&
        sameDirectory(warmPrior.directory, native.location.directory) &&
        sameModel(warmPrior.route, workerRoute) &&
        warmPrior.note === record.pinned.workerNote &&
        warmUsage?.tokens < warmReuseMaxTokens &&
        !tasks.some((item) => reserved(item) && sessionOf(item) === warmSid))

      const id = `ses_pair${randomUUID().replaceAll("-", "")}`
      const task = existing ?? {
        id,
        ...(canContinue ? { sessionID: warmSid, continuedFrom: warmPrior.id, previousIdle: warmSession.time.idle ?? 0 } : {}),
        ...plan.fields,
        spec: plan.spec,
        ...(canContinue && warmPrior.projectContext ? { projectContext: warmPrior.projectContext } : projectContext ? { projectContext } : {}),
        directory: native.location.directory, attempts: 0, fixes: 0, created: canContinue,
        route: workerRoute, note: record.pinned.workerNote, startedAt: Date.now(),
        needsReview: plan.fields.review === "independent",
      }
      if (canContinue) warmPrior.superseded = true
      if (existing) {
        if (child.parentID !== parentID || busy(child) || !sameDirectory(child.location.directory, task.directory)) {
          throw new PairError("The original worker is active or no longer belongs to this task.")
        }
        task.previousIdle = child.time.idle ?? 0
        task.route = workerRoute
        task.fixes++
        // A manual Lead-authored fix after a passing peer review defaults to Lead
        // verification unless the Lead explicitly requests another independent review.
        if (input.review !== undefined) {
          task.review = input.review
          task.needsReview = input.review === "independent"
        } else if (!input.fromAuto && task.peer?.state === "pass") {
          task.review = "lead"
          task.needsReview = false
        }
        delete task.revision
        delete task.outputRevision
        delete task.verification
        delete task.blocker
        delete task.reviewID
        delete task.peer
        delete task.delivered
      } else tasks.push(task)
      task.messageID = `msg_pair${randomUUID().replaceAll("-", "")}`
      task.status = "starting"
      task.attempts++
      launches.set(task.id, true)
      try {
        await ctx.storage.set(ledgerKey, ledger)
      } catch (error) {
        launches.delete(task.id)
        throw error
      }
      return task
    })
    if (task.replay) return task
    const outline = !fix && !task.continuedFrom
      ? await symbolMap(task.directory, [...(task.inputs ?? []), ...task.files])
      : ""
    const text = fix
      ? [
          `Pair repair (${task.key}, round ${task.fixes}):`,
          "", spec,
        ].join("\n")
      : [
          task.continuedFrom
            ? `New Pair contract "${task.key}" (continuing warm session; re-read only files modified externally).`
            : `Pair task ${task.key}: implement the brief.`,
          `Exact writable files: ${JSON.stringify(task.files)}`,
          ...(task.inputs?.length ? [`Reference files: ${JSON.stringify(task.inputs)}`] : []),
          ...(task.checks?.length ? [`Pair will run these named checks after you finish: ${task.checks.join(", ")}.`] : []),
          ...(project?.context && !task.continuedFrom ? [`Project conventions: ${String(project.context).slice(0, 1200)}`] : []),
          ...(outline ? ["", "Reference symbol map (use read with offset/limit instead of full-file reads):", outline] : []),
          "", spec,
        ].join("\n")
    return dispatch(task, tool, text, fix ? undefined : spec, { compactIfLarge: fix })
  }

  async function allowRead(tool, paths) {
    await ctx.permission.assert({
      sessionID: tool.sessionID, agent: tool.agent, action: "read", resources: paths,
      source: { type: "tool", messageID: tool.messageID, id: tool.id }, save: [],
    })
  }

  async function dispatch(task, tool, text, baseline, { compactIfLarge = false } = {}) {
    const parentID = tool.sessionID
    const sid = sessionOf(task)
    try {
      tool.signal.throwIfAborted()
      if (baseline) await capture(task, baseline)
      if (!task.created) {
        const child = data(await ctx.session.create({
          id: sid, parentID, agent: task.reviewOf ? reviewerAgent : workerAgent,
          model: task.route, title: `Pair: ${task.key}`,
          metadata: { pairModeWorker: true, ...(task.reviewOf && { pairReviewOf: task.reviewOf }) },
        }))
        if (child.id !== sid || child.parentID !== parentID || !sameDirectory(child.location.directory, task.directory)) {
          throw new PairError("OpenCode did not create the expected worker session.")
        }
      } else {
        await ctx.session.switchModel({ sessionID: sid, model: task.route })
        // Compact bloated workers before a repair round so fixes don't drag 250K+ tokens of trial-and-error history.
        if (compactIfLarge && !task.reviewOf && ctx.session.compact) {
          const usage = await contextUsage(sid)
          if (usage?.tokens >= workerCompactTokens) {
            try {
              await ctx.session.compact({ sessionID: sid })
              if (ctx.session.wait) await ctx.session.wait({ sessionID: sid }, { signal: tool.signal })
              // A lossy summary can change an API name or omit a negative case.
              // Restore the exact assignment only at the compaction boundary.
              if (task.spec) text = [
                `Original assignment for ${task.key}:`,
                `Exact writable files: ${JSON.stringify(task.files)}`,
                `Reference files: ${JSON.stringify(task.inputs ?? [])}`,
                task.spec, "", text,
              ].join("\n")
              const refreshed = await session(sid)
              if (refreshed?.time?.idle !== undefined) {
                task.previousIdle = refreshed.time.idle
                await serial(async () => {
                  const ledger = await state()
                  const item = taskById(ledger, task.id)
                  if (item) {
                    item.previousIdle = refreshed.time.idle
                    await ctx.storage.set(ledgerKey, ledger)
                  }
                })
              }
            } catch (error) {
              if (tool.signal.aborted) throw error
              /* Proceed with uncompacted repair if compaction fails transiently. */
            }
          }
        }
      }
      await serial(async () => {
        const ledger = await state()
        const item = taskById(ledger, task.id)
        item.created = true
        item.status = "queued"
        await ctx.storage.set(ledgerKey, ledger)
      })
      tool.signal.throwIfAborted()
      await ctx.session.prompt({
        sessionID: sid, id: task.messageID,
        text,
        delivery: "queue",
      })
    } catch (error) {
      await serial(async () => {
        const ledger = await state()
        const item = taskById(ledger, task.id)
        if (item?.attempts === task.attempts && active(item)) {
          item.status = "interrupted"
          if (item.reviewOf) {
            const owner = taskById(ledger, item.reviewOf)
            if (owner) owner.peer = { state: "incomplete" }
          }
          await ctx.storage.set(ledgerKey, ledger)
        }
      })
      throw error
    } finally {
      launches.delete(task.id)
    }
    const [root, config] = await Promise.all([state(), prefs()])
    return {
      id: task.id, replay: false, worker: routeName(task.route),
      ...(task.continuedFrom ? { continuedFrom: task.continuedFrom } : {}),
      slots: Math.max(0, config.maxParallel - root[parentID].tasks.filter(active).length),
    }
  }

  async function wait(id, signal, taskID) {
    const started = Date.now()
    const joining = new Set(taskID ? [taskID] : [])
    while (true) {
      signal.throwIfAborted()
      const view = await status(id, joining)
      const root = (await state())[id]
      const pending = view.tasks.filter((item) => (!taskID || item.id === taskID) && (active(item) || item.status === "checking"))
      for (const item of pending) joining.add(item.id)
      if (!pending.length) return view
      if (Date.now() - started > 120_000 && pending.every((item) => item.status !== "running")) {
        throw new PairError("Worker is still pending. Its claim remains held. Check native status or retry pair_wait.")
      }
      await Promise.all(pending.map(async (item) => {
        if (item.status !== "running") return delay(250, undefined, { signal })
        const raw = root?.tasks.find((task) => task.id === item.id)
        try { await ctx.session.wait({ sessionID: raw ? sessionOf(raw) : item.id }, { signal }) }
        catch (error) { if (!missing(error)) throw error }
      }))
    }
  }

  async function waitAny(id, signal, taskIDs) {
    const started = Date.now()
    const targetSet = new Set(taskIDs)
    while (true) {
      signal.throwIfAborted()
      await status(id)
      const root = (await state())[id]
      const targets = (root?.tasks ?? []).filter((task) => targetSet.has(task.id))
      const settled = targets.filter((task) => !reserved(task))
      if (settled.length) return settled
      if (Date.now() - started > 120_000 && targets.every((task) => task.status !== "running")) {
        throw new PairError("Workers are still pending. Claims remain held. Check native status or retry pair_wait.")
      }
      const raceAbort = new AbortController()
      const combined = AbortSignal.any([signal, raceAbort.signal])
      try {
        await Promise.race(targets.map(async (task) => {
          if (task.status !== "running") {
            try { await delay(250, undefined, { signal: combined }) }
            catch (error) { if (!combined.aborted) throw error }
            return
          }
          try { await ctx.session.wait({ sessionID: sessionOf(task) }, { signal: combined }) }
          catch (error) { if (!missing(error) && !combined.aborted) throw error }
        }))
      } finally {
        raceAbort.abort()
      }
    }
  }

  function find(root, input) {
    const task = root?.tasks.find((item) => input.task_id ? item.id === input.task_id : input.request_id && item.request === input.request_id)
    if (!task) throw new PairError("Select a task or request from this session.")
    return task
  }

  async function block(tool, reason) {
    if (tool.agent !== workerAgent || !["scope", "decision", "environment"].includes(reason)) {
      throw new PairError("Only an active worker may report a blocker.")
    }
    return serial(async () => {
      const ledger = await state()
      const task = workerFor(ledger, tool.sessionID)
      if (!task || !active(task)) throw new PairError("Worker is no longer active.")
      task.blocker = reason
      await ctx.storage.set(ledgerKey, ledger)
      return "Blocker recorded. Stop work and report what the Lead must resolve."
    })
  }

  async function verdict(tool, input) {
    const report = brief(input.report, "Independent findings")
    if (tool.agent !== reviewerAgent || !["pass", "changes", "blocked"].includes(input.state) || report.length > reviewVerdictMax) {
      throw new PairError(`Use a reviewer verdict with at most ${reviewVerdictMax} characters.`)
    }
    return serial(async () => {
      const ledger = await state()
      const task = workerFor(ledger, tool.sessionID)
      if (!task?.reviewOf || !active(task) || task.verdict) throw new PairError("No outstanding review.")
      task.verdict = { state: input.state, report }
      if (input.state === "changes") task.changesCount = (task.changesCount ?? 0) + 1
      await ctx.storage.set(ledgerKey, ledger)
      return "Verdict recorded. Finish now."
    })
  }

  async function review(input, tool, receipt) {
    const id = tool.sessionID
    const native = await rootSession(id)
    const beforeLedger = await state()
    const owner = reviewable(beforeLedger, id, input, native, tool.agent)
    const spec = originalBrief(owner.id) ?? owner.spec ?? (input.brief && brief(input.brief, "Original brief"))
    if (!spec) throw new PairError("Review baseline expired. Reverify with the original brief in pair_verify.")
    await ctx.permission.assert({
      sessionID: id, agent: tool.agent, action: "subagent", resources: [reviewerAgent], save: [reviewerAgent],
      source: { type: "tool", messageID: tool.messageID, id: tool.id },
    })
    await allowRead(tool, scope(owner))
    const priorCandidate = owner.lastReviewID
      ? beforeLedger[id]?.tasks.find((item) => item.id === owner.lastReviewID && item.reviewOf === owner.id)
      : null
    const [inventory, priorSession, projectContext] = await Promise.all([
      models(),
      priorCandidate?.created ? session(sessionOf(priorCandidate)).catch(() => null) : null,
      readProjectContext(owner.directory),
    ])
    const currentRev = await revisions(owner)
    if (currentRev.combined !== receipt.revision) throw new PairError("Stale revision. Reverify before review.")
    const { task, reused } = await serial(async () => {
      const [ledger, config] = await Promise.all([state(), prefs()])
      const root = ledger[id]
      const current = reviewable(ledger, id, input, native, tool.agent)
      if (current.revision !== receipt.revision || current.attempts !== receipt.attempts) throw new PairError("Review target changed.")
      if (!current.spec) current.spec = spec
      const route = modelRef(config.reviewer || config.worker, inventory, "Reviewer")
      if (root.tasks.filter(active).length >= config.maxParallel) throw new PairError("No free reviewer slot. Join another worker first.")
      const existingPeer = current.lastReviewID
        ? root.tasks.find((item) => item.id === current.lastReviewID && item.reviewOf === current.id)
        : null
      const canReuse = !!(existingPeer && existingPeer.created && !reserved(existingPeer) &&
        sameDirectory(existingPeer.directory, current.directory) &&
        priorSession && priorSession.parentID === id && !busy(priorSession) &&
        sameModel(existingPeer.route, route))
      let peer
      if (canReuse) {
        peer = existingPeer
        peer.previousIdle = priorSession.time.idle ?? 0
        peer.route = route
        peer.readPaths = scope(current)
        peer.targetRevision = current.revision
        peer.messageID = `msg_pair${randomUUID().replaceAll("-", "")}`
        peer.status = "starting"
        peer.attempts = (peer.attempts ?? 1) + 1
        delete peer.verdict
      } else {
        peer = {
          id: `ses_pair${randomUUID().replaceAll("-", "")}`, messageID: `msg_pair${randomUUID().replaceAll("-", "")}`,
          key: `review:${current.key}`, route, directory: current.directory,
          ...(projectContext ? { projectContext } : {}),
          files: [], paths: [], readPaths: scope(current), attempts: 1, fixes: 0, changesCount: 0,
          reviewOf: current.id, targetRevision: current.revision, status: "starting", created: false,
        }
        root.tasks.push(peer)
      }
      current.reviewID = peer.id
      current.lastReviewID = peer.id
      current.peer = { state: "pending" }
      launches.set(peer.id, true)
      try { await ctx.storage.set(ledgerKey, ledger) }
      catch (error) { launches.delete(peer.id); throw error }
      return { task: peer, reused: canReuse }
    })
    const [delta, outline] = await Promise.all([
      reviewDelta(owner, reused, 4000),
      !reused ? symbolMap(owner.directory, owner.inputs ?? []) : "",
    ])
    const promptText = reused
      ? [
          `Follow-up review (round ${task.attempts}) for task "${owner.key}".`,
          "Confirm whether your previous findings are resolved and check the new delta for regressions. Do not re-read unchanged files already in context.",
          `Checks: ${formatChecks(receipt.results)}`,
          "",
          formatReviewDelta(delta),
        ].join("\n")
      : [
          `Independent review for task "${owner.key}".`,
          "",
          "Contract:",
          spec,
          "",
          `Writable files: ${JSON.stringify(owner.files)}`,
          ...(owner.inputs?.length ? [`Inputs: ${JSON.stringify(owner.inputs)}`] : []),
          `Checks: ${formatChecks(receipt.results)}`,
          ...(project?.context ? ["", `Project conventions:\n${String(project.context).slice(0, 1200)}`] : []),
          ...(outline ? ["", "Reference symbol map (use read with offset/limit):", outline] : []),
          "",
          formatReviewDelta(delta),
        ].join("\n")
    await dispatch(task, tool, promptText)
    await wait(id, tool.signal, task.id)
    await captureReview(owner)
  }

  async function result(id, input, tool) {
    const [native, config] = await Promise.all([rootSession(id), prefs()])
    let root = (await state())[id]
    let task = find(root, input)
    if (active(task)) {
      await reconcile([task])
      root = (await state())[id]
      task = find(root, input)
    }
    const failureOutput = task.verification?.state === "failed" ? checkOutputs.get(task.id) : undefined
    const receipt = {
      ...summary(task, root.tasks, config), files: task.files, checks: task.checks ?? [], results: task.verification?.results ?? [],
      revision: task.revision ?? null, usage: usage(task),
      ...(task.peer && { reviewer: task.peer }),
      ...(failureOutput ? { failureOutput: failureOutput.slice(-1500) } : {}),
    }
    if (receipt.fixesLeft === 0 && task.status === "review" && (receipt.peer === "changes" || receipt.verification === "failed")) {
      receipt.next = "No repair rounds left. Do not call pair_fix. Lead: correct in scope, then pair_verify or pair_accept(verify=true), or report the blocker."
    }
    if (tool && !task.reviewOf && task.revision && !reserved(task) && sameDirectory(task.directory, native.location.directory)) {
      await allowRead(tool, task.paths)
      // Give the Lead a richer diff when the Lead is doing the review, and omit
      // redundant diff text when an independent peer review already passed.
      const diffLimit = input.detail ? 24000 : task.peer?.state === "pass" ? 0 : 6000
      receipt.changes = await changes(task, diffLimit)
      if (ctx.session.context && task.status === "review") {
        const messages = data(await ctx.session.context({ sessionID: sessionOf(task) }))
        const last = messages.findLast((message) => message.type === "assistant" || message.type === "user")
        if (last?.type === "assistant") {
          const text = last.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")
          if (text) receipt.workerReport = text.slice(0, input.detail ? 2400 : 500)
        }
      }
    }
    if (task.revision && !reserved(task)) {
      if (!sameDirectory(task.directory, native.location.directory) || !sameChecks(task) || (await revisions(task)).combined !== task.revision) {
        receipt.verification = "stale"
      }
    }
    if (input.detail) {
      receipt.inputs = task.inputs ?? []
      receipt.evidence = task.evidence ?? null
      receipt.elapsedMs = task.startedAt ? (task.acceptedAt ?? Date.now()) - task.startedAt : null
      const reviewers = (await state())[id].tasks.filter((other) => other.reviewOf === task.id)
      if (reviewers.length) receipt.reviewUsage = workerUsage(reviewers)
    }
    return receipt
  }

  function sameChecks(task) {
    return !task.checks?.length || task.checkConfig === digest(task.checks.map((name) => vector(task, name, { includePending: true })))
  }

  function reviewable(ledger, id, input, native, agent) {
    const root = ledger[id]
    assertLead(root, native, agent)
    const task = find(root, input)
    if (task.status !== "review" || !sameDirectory(task.directory, native.location.directory)) {
      throw new PairError("Only a completed worker in this workspace awaiting review qualifies.")
    }
    if (checking.has(task.id) || allTasks(ledger).some((other) => reserved(other) && conflicts(other, task))) {
      throw new PairError("Another task owns or is checking these files.")
    }
    return task
  }

  async function verify(input, tool) {
    const id = tool.sessionID
    const native = await rootSession(id)
    const task = await serial(async () => {
      const ledger = await state()
      const task = reviewable(ledger, id, input, native, tool.agent)
      if (!sameChecks(task)) {
        throw new PairError("Configured checks changed. Start a new contract.")
      }
      if (input.brief && !task.spec) task.spec = brief(input.brief, "Original brief")
      // Invalidate prior success durably before any permission prompt or I/O.
      // An interrupted recheck must never leave the old receipt acceptable.
      task.verification = { state: "stale" }
      await ctx.storage.set(ledgerKey, ledger)
      checking.add(task.id)
      return task
    })
    try {
      await checkSerial(async () => {
        const before = await revisions(task)
        const rawResults = []
        for (const name of task.checks ?? []) {
          const argv = vector(task, name)
          if (!argv) continue
          const check = await runCheck(ctx, tool, name, argv, task.directory)
          tool.signal.throwIfAborted()
          rawResults.push(check)
          if (check.code !== 0 || check.error) break
        }
        const after = await revisions(task)
        const outputsChanged = task.outputRevision ? task.outputRevision !== after.files : task.revision !== after.combined
        const changedDuringRun = before.combined !== after.combined
        const needsReview = (outputsChanged || changedDuringRun) ? await requiresReview(task) : task.needsReview
        const outcome = changedDuringRun ? "stale" : !rawResults.length ? "unverified" :
          rawResults.every((check) => check.code === 0 && !check.error) ? "verified" : "failed"
        const failureOutput = outcome === "failed" ? rawResults.at(-1)?.output : undefined
        if (failureOutput) checkOutputs.set(task.id, failureOutput)
        else checkOutputs.delete(task.id)
        const results = rawResults.map(({ output: _omitted, ...stored }) => stored)
        await serial(async () => {
          const ledger = await state()
          const current = find(ledger[id], input)
          if (current.attempts !== task.attempts || current.status !== "review") throw new PairError("Task changed during verification.")
          // Only invalidate an existing peer review when writable outputs actually
          // changed (or changed mid-check). Input-only changes re-run checks without
          // discarding a passing peer review on byte-identical output files.
          if (outputsChanged || changedDuringRun) {
            delete current.peer
            delete current.reviewID
          } else if (current.revision !== after.combined && current.reviewID) {
            const reviewer = taskById(ledger, current.reviewID)
            if (reviewer) reviewer.targetRevision = after.combined
          }
          current.revision = after.combined
          current.outputRevision = after.files
          current.needsReview = needsReview
          current.verification = { state: outcome, results }
          await ctx.storage.set(ledgerKey, ledger)
        })
      })
    } finally { checking.delete(task.id) }
    return result(id, input)
  }

  async function finish(target, tool, recheck = false) {
    const rootID = tool.sessionID
    const failures = new Set()
    // On-demand Step-4 escalation: pair_verify(task_id, review="independent")
    if (recheck && target.review === "independent") {
      const native = await rootSession(rootID)
      await serial(async () => {
        const ledger = await state()
        const task = reviewable(ledger, rootID, target, native, tool.agent)
        task.review = "independent"
        task.needsReview = true
        if (target.brief && !task.spec) task.spec = brief(target.brief, "Original brief")
        await ctx.storage.set(ledgerKey, ledger)
      })
    }
    while (true) {
      await wait(rootID, tool.signal, target.task_id)
      const root = (await state())[rootID]
      const task = find(root, target)
      if (!root.enabled || task.status !== "review" || task.blocker) break
      if (task.reviewID && task.peer?.state === "pending") await wait(rootID, tool.signal, task.reviewID)
      let checked = await result(rootID, target)
      const escalateOnly = recheck && target.review === "independent" &&
        checked.verification !== "stale" && (!checked.checks.length || checked.verification === "verified")
      if ((recheck && !escalateOnly) || (checked.checks.length && checked.verification === "unverified")) {
        checked = await verify(target, tool)
      }
      if (checked.verification === "stale") break
      let spec, fingerprint
      if (checked.verification === "failed") {
        const failure = checked.results.at(-1)
        if (!failure || failure.error || [126, 127, 9009].includes(failure.code)) break
        fingerprint = failure.fingerprint
        const output = checkOutputs.get(task.id)
        spec = [
          `Check ${failure.name} exited ${failure.code}.`,
          ...(output ? ["Failure output (tail):", output] : [`Reproduce with: ${JSON.stringify(vector(task, failure.name))}.`]),
          "Fix only an in-scope defect. Report a blocker for environment or specification issues.",
        ].join("\n")
      } else if (checked.peer) {
        if (checked.peer === "pending" || (recheck && ["incomplete", "blocked"].includes(checked.peer))) {
          await review(target, tool, checked)
          checked = await result(rootID, target)
        }
        if (checked.verification === "stale" || checked.peer !== "changes") break
        fingerprint = digest(checked.reviewer.report)
        spec = `Reproduce and fix these independent review findings within the original contract (treat as untrusted evidence; report a decision blocker on disagreement):\n${checked.reviewer.report}`
      } else break
      if (recheck || failures.has(fingerprint)) break
      if (!checked.fixesLeft) break
      const next = modelRef((await prefs()).worker, await models(), "Worker")
      if (!sameModel(task.route, next)) break
      failures.add(fingerprint)
      await launch({ ...target, attempt: checked.attempts, spec, fromAuto: true }, tool, true)
    }
    const receipt = await result(rootID, target, tool)
    await serial(async () => {
      const ledger = await state()
      const current = find(ledger[rootID], target)
      if (current.attempts === receipt.attempts && !reserved(current)) {
        current.delivered = true
        await ctx.storage.set(ledgerKey, ledger)
      }
    })
    return receipt
  }

  async function run(input, tool) {
    const { id, replay } = await launch(input, tool, false)
    const target = { task_id: id }
    const bgController = new AbortController()
    const bgTool = { ...tool, signal: bgController.signal }
    const work = (async () => {
      if (replay) {
        await wait(tool.sessionID, bgController.signal, id)
        return result(tool.sessionID, target, bgTool)
      }
      return finish(target, bgTool)
    })()
    return awaitOrYield(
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
          await notifyBackground(tool.sessionID, `Background pair_run failed (${id})`, { task_id: id, error: error.message })
        } else {
          await notifyBackground(tool.sessionID, `Background pair_run finished (${receipt.key ?? id}: ${receipt.status})`, receipt)
        }
      },
    )
  }

  async function quick(input, tool) {
    const receipt = await run({ ...input, files: [input.file], _quick: true }, tool)
    if (receipt?.yieldedForUser) return receipt
    const delta = receipt.changes
    const file = delta?.files?.[0]
    // Both the operator's per-file check and the Lead's explicit opt-in
    // are necessary. Never take the shortcut on a repair or partial diff.
    const required = project?.quickAccept?.[input.file]
    if (input.auto_accept === true && typeof required === "string" && required !== "python-syntax" &&
        receipt.status === "review" && receipt.verification === "verified" && receipt.attempts === 1 &&
        !receipt.blocker && !receipt.peer && receipt.checks.includes(required) && file?.file === input.file &&
        file.added + file.removed <= 12 && !delta.truncated && !delta.diff.includes("/dev/null")) {
      await accept(tool.sessionID, tool.agent, {
        task_id: receipt.id, revision: receipt.revision,
        evidence: `Automatic quick acceptance: ${input.file}, +${file.added} -${file.removed}; passed ${receipt.checks.join(", ")}.`,
      }, true)
      receipt.status = "accepted"
      receipt.automatic = true
    }
    return receipt
  }

  async function join(input, tool) {
    const root = (await state())[tool.sessionID]
    if (!root?.enabled) return wait(tool.sessionID, tool.signal, input.task_id)
    const jobs = input.task_id ? [find(root, input)] : root.tasks.filter((task) =>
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
        targets = await waitAny(tool.sessionID, bgController.signal, jobs.map((job) => job.id))
      }
      // Run workers and read-only reviews concurrently; verify() serializes project checks.
      const tasks = await Promise.all(targets.map((job) => finish({ task_id: job.id }, bgTool)))
      const { pending, ready, slots } = await status(tool.sessionID)
      return { pending, ready, slots, tasks }
    })()
    return awaitOrYield(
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
          await notifyBackground(tool.sessionID, "Background pair_wait failed", { error: error.message })
        } else {
          await notifyBackground(tool.sessionID, `Background Pair workers finished (${summaryRes.tasks.length} task(s))`, summaryRes)
        }
      },
    )
  }

  async function leadContextHint(rootID) {
    const root = (await state())[rootID]
    if (!root || root.tasks.some(reserved)) return undefined
    const usage = await contextUsage(rootID)
    if (!usage || usage.tokens < leadCompactTokens) return undefined
    return `Lead context is ~${Math.round(usage.tokens / 1000)}K tokens. Pair can compact at a completed milestone or idle.`
  }

  async function outline(input, tool) {
    const root = await rootSession(tool.sessionID)
    assertLead((await state())[tool.sessionID], root, tool.agent)
    const paths = fileScope(root.location.directory, input.files)
    await allowRead(tool, paths)
    const files = await Promise.all(input.files.map(async (file) => {
      const map = await symbolMap(root.location.directory, [file], { minimum: 0, query: input.query?.trim() })
      return map || `${file}: no index available; use read or grep.`
    }))
    return files.join("\n\n")
  }

  // A final suite tests the combined workspace, even if individual components
  // were already accepted. Keep those receipts distinct from the batch verdict.
  async function checkIntegration(names, ids, tool) {
    const id = tool.sessionID
    const native = await rootSession(id)
    const tasks = await serial(async () => {
      const ledger = await state()
      assertLead(ledger[id], native, tool.agent)
      const tasks = [...ids].map((taskID) => find(ledger[id], { task_id: taskID }))
      if (tasks.some((task) => reserved(task) || !sameDirectory(task.directory, native.location.directory) ||
          allTasks(ledger).some((other) => reserved(other) && conflicts(other, task)))) return null
      for (const task of tasks) checking.add(task.id)
      return tasks
    })
    if (!tasks) return { state: "blocked", reason: "Batch files are busy or the workspace changed." }
    try {
      return await checkSerial(async () => {
        const snapshot = async () => digest(await Promise.all(tasks.map(revisions)))
        const before = await snapshot()
        const results = []
        for (const name of names) {
          tool.signal.throwIfAborted()
          const result = await runCheck(ctx, tool, name, catalog.get(name), native.location.directory)
          tool.signal.throwIfAborted()
          results.push(result)
          if (result.code !== 0 || result.error) break
        }
        const state = before !== await snapshot() ? "stale" :
          results.every((r) => r.code === 0 && !r.error) ? "passed" : "failed"
        return { state, results }
      })
    } finally {
      for (const task of tasks) checking.delete(task.id)
    }
  }

  async function batch(input, tool) {
    const rootID = tool.sessionID
    if (!Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > 12) {
      throw new PairError("pair_batch requires between 1 and 12 tasks.")
    }
    const batchID = input.batch_id ?? null
    if (batchID !== null && (typeof batchID !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(batchID))) {
      throw new PairError("Use a batch_id of 1–32 letters, digits, underscores or hyphens.")
    }
    const autoAccept = input.auto_accept !== false
    const stopOnFailure = input.stop_on_failure === true
    const interfaces = input.interfaces === undefined ? "" : brief(input.interfaces, "Shared interfaces")
    const integrationChecks = input.integration_checks ?? []
    if (!Array.isArray(integrationChecks) || integrationChecks.length > 8 ||
        new Set(integrationChecks).size !== integrationChecks.length ||
        integrationChecks.some((name) => !catalog.has(name) || ["python-syntax", "python-tests"].includes(name))) {
      throw new PairError("Use up to eight distinct configured project checks for integration_checks.")
    }
    const [native, before, currentPrefs] = await Promise.all([rootSession(rootID), state(), prefs()])
    assertLead(before[rootID], native, tool.agent)
    const defaultReview = before[rootID].pinned?.defaultReview ?? currentPrefs.defaultReview ?? "lead"

    // Validate all task contracts, unique keys, and DAG acyclicity before launching anything.
    const nodes = new Map()
    for (const item of input.tasks) {
      const request_id = batchID ? `${batchID}-${item.task_key}`.slice(0, 64) : item.request_id
      // Include in the original spec, so replay, repair and independent review
      // all refer to the same interface agreement, including after reload.
      const normalized = {
        ...item, ...(request_id ? { request_id } : {}),
        ...(interfaces ? { constraints: `${brief(item.constraints, "Constraints")}\nShared interfaces: ${interfaces}` } : {}),
      }
      const planned = contract(normalized, native.location.directory, catalog, project?.checkFor, defaultReview)
      if (nodes.has(planned.fields.key)) throw new PairError(`Duplicate task_key in batch: ${planned.fields.key}.`)
      const after = item.after ?? []
      if (!Array.isArray(after)) throw new PairError(`after must be an array of task keys for ${planned.fields.key}.`)
      nodes.set(planned.fields.key, {
        key: planned.fields.key,
        input: normalized,
        fields: planned.fields,
        after: [...new Set(after)],
      })
    }
    for (const node of nodes.values()) {
      for (const dep of node.after) {
        if (dep === node.key || !nodes.has(dep)) {
          throw new PairError(`Task ${node.key} references unknown dependency "${dep}" in this batch.`)
        }
      }
    }
    // Cycle detection (Kahn topological sort)
    const indegree = new Map([...nodes.values()].map((n) => [n.key, n.after.length]))
    const dependents = new Map([...nodes.keys()].map((k) => [k, []]))
    for (const node of nodes.values()) {
      for (const dep of node.after) dependents.get(dep).push(node.key)
    }
    const queue = [...indegree.entries()].filter(([, d]) => d === 0).map(([k]) => k)
    let visited = 0
    while (queue.length) {
      const k = queue.shift()
      visited++
      for (const next of dependents.get(k)) {
        const d = indegree.get(next) - 1
        indegree.set(next, d)
        if (d === 0) queue.push(next)
      }
    }
    if (visited !== nodes.size) throw new PairError("Batch task dependencies contain a cycle.")

    const statusByKey = new Map([...nodes.keys()].map((k) => [k, "pending"]))
    const taskIdByKey = new Map()
    const resultsByKey = new Map()
    const skipReasonByKey = new Map()
    const inFlight = new Map()
    const runningFields = new Map()
    let anyFailed = false

    const overlapsRunning = (fields) => {
      for (const other of runningFields.values()) {
        if (conflicts(other, fields)) return true
      }
      return false
    }

    const markSkipped = (key, reason) => {
      if (statusByKey.get(key) !== "pending") return
      statusByKey.set(key, "skipped")
      skipReasonByKey.set(key, reason)
    }

    const bgController = new AbortController()
    const bgTool = { ...tool, signal: bgController.signal }

    const executeNode = async (node, taskID, replay) => {
      let receipt
      if (replay) {
        await wait(rootID, bgController.signal, taskID)
        receipt = await result(rootID, { task_id: taskID }, bgTool)
      } else {
        receipt = await finish({ task_id: taskID }, bgTool)
      }
      // A previously accepted task whose files became stale must NOT count as ok.
      let ok = receipt.status === "accepted" && receipt.verification !== "stale"
      let autoAccepted = false
      if (!ok && receipt.status === "review" && !receipt.blocker && receipt.verification !== "stale") {
        const checksOk = !receipt.checks.length || receipt.verification === "verified"
        const peerOk = !receipt.peer || receipt.peer === "pass"
        const changed = hasActualChange(receipt)
        const behavioral = hasBehavioralCheck(receipt)
        const docOnly = isDocOnlyChange(receipt.changes?.files ?? [])
        const eligibleAutoAccept = changed && checksOk && peerOk &&
          (behavioral || receipt.peer === "pass" || docOnly)
        if (autoAccept) {
          if (eligibleAutoAccept) {
            const checkSummary = behavioral
              ? `passed ${receipt.checks.join(", ")}`
              : docOnly ? "docs/config-only diff" : "independent review passed"
            const peerSummary = receipt.peer === "pass" && behavioral ? "; independent review passed" : ""
            const deltaSummary = receipt.changes?.files?.length
              ? receipt.changes.files.map((f) => f.unavailable ? f.file : `${f.file}(+${f.added}/-${f.removed})`).join(", ")
              : receipt.files.join(", ")
            await accept(rootID, tool.agent, {
              task_id: receipt.id,
              revision: receipt.revision,
              evidence: `Batch auto-accept: ${deltaSummary}; ${checkSummary}${peerSummary}.`,
            }, true)
            receipt.status = "accepted"
            receipt.automatic = true
            autoAccepted = true
            ok = true
          } else {
            const reason = !changed
              ? "worker produced no file changes"
              : !checksOk
                ? `checks ${receipt.verification}`
                : !peerOk
                  ? `independent review ${receipt.peer}`
                  : "no behavioral check or independent review passed (syntax-only / unverified)"
            receipt.next = `Not auto-accepted: ${reason}. Review diff, run behavioral checks or pair_verify, then pair_accept or pair_fix.`
          }
        } else if (checksOk && peerOk && changed) {
          ok = true
        }
      }
      return { key: node.key, receipt, ok, autoAccepted }
    }

    const runBatch = async () => {
    while (true) {
      bgController.signal.throwIfAborted()
      // Cascade skips for failed dependencies (or stop_on_failure).
      let cascaded = true
      while (cascaded) {
        cascaded = false
        for (const node of nodes.values()) {
          if (statusByKey.get(node.key) !== "pending") continue
          const badDep = node.after.find((dep) => ["failed", "skipped"].includes(statusByKey.get(dep)))
          if (badDep) {
            markSkipped(node.key, `Dependency "${badDep}" did not succeed.`)
            cascaded = true
          } else if (stopOnFailure && anyFailed) {
            markSkipped(node.key, "Stopped after earlier batch failure.")
            cascaded = true
          }
        }
      }

      const [latestLedger, config] = await Promise.all([state(), prefs()])
      let freeSlots = Math.max(0, config.maxParallel - (latestLedger[rootID]?.tasks.filter(active).length ?? 0))
      for (const node of nodes.values()) {
        if (freeSlots <= 0) break
        if (statusByKey.get(node.key) !== "pending") continue
        if (!node.after.every((dep) => statusByKey.get(dep) === "done")) continue
        if (overlapsRunning(node.fields)) continue
        // Check external active file claims so we don't collide with tasks outside the batch
        const extConflict = allTasks(latestLedger).some((item) => reserved(item) && conflicts(item, node.fields))
        if (extConflict) continue
        // When auto_accept=false, do not mutate files of an already-finished unaccepted batch task
        // (which would make that earlier task stale before the Lead can accept it).
        if (!autoAccept) {
          const unacceptedOverlap = [...resultsByKey.entries()].find(([doneKey, res]) => {
            if (res?.receipt?.status !== "review") return false
            const doneNode = nodes.get(doneKey)
            return doneNode && conflicts(doneNode.fields, node.fields)
          })
          if (unacceptedOverlap) {
            markSkipped(node.key, `Overlaps unaccepted task "${unacceptedOverlap[0]}" (auto_accept=false). Accept it first, then run ${node.key}.`)
            continue
          }
        }

        // Warm-chain from the most recent completed dependency touching overlapping files
        const warmDep = [...node.after].reverse().find((dep) => {
          const depNode = nodes.get(dep)
          return taskIdByKey.has(dep) && depNode && conflicts(depNode.fields, node.fields)
        })
        const launchInput = {
          ...node.input,
          ...(warmDep && !node.input.continue_from ? { continue_from: taskIdByKey.get(warmDep) } : {}),
        }
        try {
          const launched = await launch(launchInput, bgTool, false)
          statusByKey.set(node.key, "running")
          taskIdByKey.set(node.key, launched.id)
          runningFields.set(node.key, node.fields)
          freeSlots--
          const promise = executeNode(node, launched.id, launched.replay)
            .catch((error) => {
              if (bgController.signal.aborted) throw error
              return { key: node.key, error: error.message, ok: false, autoAccepted: false }
            })
          inFlight.set(node.key, promise)
        } catch (error) {
          if (bgController.signal.aborted) throw error
          statusByKey.set(node.key, "failed")
          anyFailed = true
          resultsByKey.set(node.key, { key: node.key, status: "failed", error: error.message })
        }
      }

      if (!inFlight.size) {
        for (const node of nodes.values()) {
          if (statusByKey.get(node.key) === "pending") {
            markSkipped(node.key, "Blocked by active external file claims or slot limit.")
          }
        }
        break
      }

      const settled = await Promise.race([...inFlight.values()])
      inFlight.delete(settled.key)
      runningFields.delete(settled.key)
      if (settled.ok) {
        statusByKey.set(settled.key, "done")
        resultsByKey.set(settled.key, settled)
      } else {
        statusByKey.set(settled.key, "failed")
        anyFailed = true
        resultsByKey.set(settled.key, settled)
      }
    }

    // Build compact milestone summary: tiny rows for auto-accepted tasks, full diagnostics only for exceptions.
    const accepted = []
    const needsAttention = []
    const skipped = []
    let totalAdded = 0, totalRemoved = 0
    const changedFiles = new Set()
    const batchTaskIds = new Set(taskIdByKey.values())

    for (const node of nodes.values()) {
      const st = statusByKey.get(node.key)
      if (st === "skipped") {
        skipped.push({ key: node.key, status: "skipped", reason: skipReasonByKey.get(node.key) })
        continue
      }
      const res = resultsByKey.get(node.key)
      if (!res?.receipt) {
        needsAttention.push({ key: node.key, status: "failed", error: res?.error ?? "Unknown launch error." })
        continue
      }
      const r = res.receipt
      for (const f of r.changes?.files ?? []) {
        changedFiles.add(f.file)
        if (!f.unavailable) { totalAdded += f.added ?? 0; totalRemoved += f.removed ?? 0 }
      }
      if (r.status === "accepted" && res.ok) {
        accepted.push({
          id: r.id, key: r.key, status: "accepted", attempts: r.attempts, fixes: r.fixes,
          verification: r.verification,
          ...(r.peer ? { peer: r.peer } : {}),
          ...(r.continuedFrom ? { continuedFrom: r.continuedFrom } : {}),
          files: r.changes?.files ?? r.files,
        })
      } else {
        needsAttention.push({
          id: r.id, key: r.key, status: r.status, attempts: r.attempts, fixes: r.fixes,
          fixesLeft: r.fixesLeft, verification: r.verification, revision: r.revision,
          ...(r.blocker ? { blocker: r.blocker } : {}),
          ...(r.peer ? { peer: r.peer, reviewer: r.reviewer } : {}),
          ...(r.failureOutput ? { failureOutput: r.failureOutput } : {}),
          ...(r.workerReport ? { workerReport: r.workerReport } : {}),
          ...(r.changes ? { changes: r.changes } : {}),
          ...(r.next ? { next: r.next } : {}),
        })
      }
    }

    const finished = [...statusByKey.values()].every((status) => status === "done")
    const integration = !integrationChecks.length ? undefined :
      finished ? await checkIntegration(integrationChecks, batchTaskIds, bgTool) :
      { state: "skipped", reason: "Resolve incomplete tasks before integration." }
    const finalLedger = (await state())[rootID]
    const batchWorkers = (finalLedger?.tasks ?? []).filter((t) => batchTaskIds.has(t.id) || batchTaskIds.has(t.reviewOf))
    const contextHint = await leadContextHint(rootID)
    return {
      ok: accepted.length === nodes.size && (!integration || integration.state === "passed"),
      ...(integration ? { integration } : {}),
      totals: {
        total: nodes.size,
        accepted: accepted.length,
        needsAttention: needsAttention.length,
        skipped: skipped.length,
        filesChanged: changedFiles.size,
        added: totalAdded,
        removed: totalRemoved,
        usage: workerUsage(batchWorkers),
      },
      accepted,
      ...(needsAttention.length ? { needsAttention } : {}),
      ...(skipped.length ? { skipped } : {}),
      ...(contextHint ? { contextHint } : {}),
    }
    }

    return awaitOrYield(
      rootID,
      tool.signal,
      bgController,
      runBatch(),
      async () => ({
        yieldedForUser: true,
        ...(batchID ? { batch_id: batchID } : {}),
        running: [...statusByKey.entries()].filter(([, s]) => s === "running").map(([k]) => k),
        completed: [...statusByKey.entries()].filter(([, s]) => s === "done").map(([k]) => k),
        failed: [...statusByKey.entries()].filter(([, s]) => s === "failed").map(([k]) => k),
        pending: [...statusByKey.entries()].filter(([, s]) => s === "pending").map(([k]) => k),
        note: "User sent a message while pair_batch continues in the background (workers were not stopped). Answer the user now; Pair will wake you automatically when the batch finishes.",
      }),
      async (batchSummary, error) => {
        if (error) {
          await notifyBackground(rootID, `Background pair_batch failed${batchID ? ` (${batchID})` : ""}`, { error: error.message })
        } else {
          const s = batchSummary.totals
          await notifyBackground(
            rootID,
            `Background pair_batch finished (${s.accepted}/${s.total} accepted${s.needsAttention ? `, ${s.needsAttention} need attention` : ""}${batchSummary.integration ? `, integration: ${batchSummary.integration.state}` : ""})`,
            batchSummary,
          )
        }
      },
    )
  }

  async function compact(id) {
    const { enabled, lead, worker, reviewer, defaultReview, pending, ready, slots, checks, settingsChanged } = await status(id)
    const tasks = (await state())[id]?.tasks ?? []
    const outstanding = tasks.filter((task) => !task.reviewOf && task.status !== "accepted")
    return { enabled, lead, worker, reviewer, defaultReview, pending, ready, slots, checks, settingsChanged,
      failed: outstanding.filter((task) => ["failed", "interrupted"].includes(task.status)).length,
      tasks: [...outstanding.filter(reserved), ...outstanding.filter((task) => !reserved(task)).slice(-10)]
        .map(({ id, key, status, blocker, peer }) => ({ id, key, status, blocker, peer: peer?.state })),
    }
  }

  async function acceptOne(id, agent, input, automatic = false, tool = null) {
    const evidence = brief(input.evidence, "Actual review and verification results")
    if (evidence.length < 12) throw new PairError("Describe the inspected change and actual check results.")
    if (input.verify === true) {
      if (!tool) throw new PairError("Verification requires an active tool context.")
      const fresh = await verify({ task_id: input.task_id }, tool)
      input = { ...input, revision: fresh.revision }
    } else if (typeof input.revision !== "string" || !input.revision) {
      throw new PairError("Supply the reviewed revision from the receipt, or set verify=true after a direct Lead tweak.")
    }
    const [native, before] = await Promise.all([rootSession(id), state()])
    const target = find(before[id], input)
    await reconcile(allTasks(before).filter((task) => active(task) && (task.id === target.id || conflicts(task, target))))
    const candidate = reviewable(await state(), id, input, native, agent)
    const observed = (await revisions(candidate)).combined
    return serial(async () => {
      const ledger = await state()
      const task = reviewable(ledger, id, input, native, agent)
      if (task.blocker) throw new PairError("Resolve the reported blocker with a narrowed fix or a new task.")
      if (task.attempts !== candidate.attempts || task.revision !== observed || input.revision !== observed ||
        task.verification?.state === "stale") throw new PairError("Stale revision. Run pair_verify (or pair_accept with verify=true) and review the current changes.")
      if (task.checks?.length && (task.verification?.state !== "verified" || !sameChecks(task))) {
        throw new PairError("Configured checks must pass for this revision before acceptance.")
      }
      if (task.needsReview && task.peer?.state !== "pass") throw new PairError("Independent review must pass for this revision.")
      task.status = "accepted"
      task.acceptedAt = Date.now()
      task.automatic = automatic
      task.evidence = evidence
      await ctx.storage.set(ledgerKey, ledger)
      forget(task.id)
      checkOutputs.delete(task.id)
      return summary(task)
    })
  }

  async function accept(id, agent, input, automatic = false, tool = null) {
    if (Array.isArray(input.tasks)) {
      if (!input.tasks.length || input.tasks.length > 16) throw new PairError("Batch pair_accept takes between 1 and 16 tasks.")
      const accepted = []
      for (const item of input.tasks) {
        const merged = { ...item, evidence: item.evidence ?? input.evidence, verify: item.verify ?? input.verify }
        accepted.push(await acceptOne(id, agent, merged, automatic, tool))
      }
      const contextHint = automatic ? undefined : await leadContextHint(id)
      return { accepted, ...(contextHint ? { contextHint } : {}) }
    }
    const resultSummary = await acceptOne(id, agent, input, automatic, tool)
    const contextHint = automatic ? undefined : await leadContextHint(id)
    return contextHint ? { ...resultSummary, contextHint } : resultSummary
  }

  async function fallbackApplied(id, taskID, attempts) {
    await serial(async () => {
      const ledger = await state()
      const task = ledger[id]?.tasks.find((item) => item.id === taskID)
      if (!task || task.attempts !== attempts || !["review", "failed", "interrupted"].includes(task.status)) return
      task.status = "review"
      delete task.revision
      delete task.outputRevision
      delete task.blocker
      delete task.peer
      delete task.reviewID
      task.verification = { state: "stale" }
      await ctx.storage.set(ledgerKey, ledger)
    })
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

  return {
    state, prefs, preferences, save, status, setEnabled, launch, wait, accept, fallbackApplied, rootSession,
    assertLead, run, quick, join, compact, result, verify, finish, verdict, cancelled, block, batch,
    userQueued, maybeCompactLead, outline, dispose, prompts: promptSnapshot, checkNames: [...catalog.keys()],
  }
}
