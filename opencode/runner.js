import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import {
  active, brief, fileScope, modelRef, PairError, resolveWorkerRoute,
  reviewerAgent, warmReuseMaxTokens, workerAgent, workerCompactTokens,
} from "./policy.js"
import { contract, revisions } from "./contract.js"
import { capture, requiresReview } from "./changes.js"
import { symbolMap } from "./symbols.js"
import {
  allTasks, budget, busy, claimed, data, markTaskInterrupted, markTaskQueued, missing,
  readProjectContext, readWorkerReport, reserved, resetTaskForFix, rootOfTask, routeName,
  sameDirectory, sameModel, scope, sessionOf, taskById, usage, workerFor,
} from "./ledger.js"

export function createRunner({
  ctx, rt, store, prefs, session, models, contextUsage, rootSession, assertLead, catalog, project,
}) {
  const state = store.read

  async function allowRead(tool, paths) {
    await ctx.permission.assert({
      sessionID: tool.sessionID, agent: tool.agent, action: "read", resources: paths,
      source: { type: "tool", messageID: tool.messageID, id: tool.id }, save: [],
    })
  }

  // Native reads can wait on another location. Never hold the ledger writer
  // while waiting on them; compare the exact attempt again at commit.
  async function reconcile(tasks) {
    const updates = await Promise.all(tasks.filter((task) => active(task) && !rt.launches.has(task.id)).map(async (task) => {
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
          patch.fileHashes = rev.fileHashes
          patch.inputHashes = rev.inputHashes
          patch.needsReview = await requiresReview(task)
        }
        catch { patch.verification = { state: "stale" } }
        const report = await readWorkerReport(ctx, sessionOf(task))
        if (report) patch.workerReport = report
      }
      return { task, patch }
    }))
    if (!updates.some(Boolean)) return
    await store.mutate((ledger, _touch, draft) => {
      for (const { task, patch } of updates.filter(Boolean)) {
        const rootID = rootOfTask(ledger, task.id)
        if (!rootID) continue
        const preview = taskById(ledger, task.id)
        if (preview?.attempts !== task.attempts || preview.status !== task.status || rt.launches.has(task.id)) continue
        draft(rootID)
        const latest = taskById(ledger, task.id)
        Object.assign(latest, patch)
        if (latest.reviewOf && !active(latest)) {
          const ownerRootID = rootOfTask(ledger, latest.reviewOf)
          if (ownerRootID) {
            const ownerPreview = taskById(ledger, latest.reviewOf)
            if (ownerPreview?.reviewID === latest.id && ownerPreview.revision === latest.targetRevision) {
              draft(ownerRootID)
              const owner = taskById(ledger, latest.reviewOf)
              owner.peer = latest.status === "reviewed" && latest.verdict ? latest.verdict : { state: "incomplete" }
            }
          }
        }
      }
    })
  }

  async function cancelled(event) {
    const sessionID = event?.sessionID
    const inboxID = event?.inboxID
    if (typeof sessionID !== "string" || !sessionID.startsWith("ses_pair")) return
    await store.mutate((ledger, _touch, draft) => {
      const preview = workerFor(ledger, sessionID)
      if (!preview || !active(preview) || preview.messageID !== inboxID) return
      draft(rootOfTask(ledger, preview.id))
      if (preview.reviewOf) draft(rootOfTask(ledger, preview.reviewOf))
      const task = workerFor(ledger, sessionID)
      markTaskInterrupted(ledger, task)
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
          const currentUsage = await contextUsage(sid)
          if (currentUsage?.tokens >= workerCompactTokens) {
            let compacted = false
            try {
              await ctx.session.compact({ sessionID: sid })
              if (ctx.session.wait) await ctx.session.wait({ sessionID: sid }, { signal: tool.signal })
              compacted = true
              // A lossy summary can change an API name or omit a negative case.
              // Restore the exact assignment only at the compaction boundary.
              if (task.spec) text = [
                `Original assignment for ${task.key}:`,
                `Exact writable files: ${JSON.stringify(task.files)}`,
                `Reference files: ${JSON.stringify(task.inputs ?? [])}`,
                task.spec, "", text,
              ].join("\n")
            } catch (error) {
              if (tool.signal.aborted) throw error
              /* Proceed with uncompacted repair if compaction fails transiently. */
            }
            // Refresh previousIdle even if compaction threw after advancing idle
            // time so reconcile() never mistakes compaction idle for task completion.
            try {
              const refreshed = await session(sid)
              if (refreshed?.time?.idle !== undefined && (compacted || refreshed.time.idle > (task.previousIdle ?? 0))) {
                task.previousIdle = refreshed.time.idle
                await store.mutate((ledger, touch) => {
                  const item = taskById(ledger, task.id)
                  if (item) {
                    item.previousIdle = refreshed.time.idle
                    touch(parentID)
                  }
                }, parentID)
              }
            } catch (error) {
              if (tool.signal.aborted) throw error
            }
          }
        }
      }
      await store.mutate((ledger, touch) => {
        const item = taskById(ledger, task.id)
        markTaskQueued(item)
        touch(parentID)
      }, parentID)
      tool.signal.throwIfAborted()
      await ctx.session.prompt({
        sessionID: sid, id: task.messageID,
        text,
        delivery: "queue",
      })
    } catch (error) {
      await store.mutate((ledger, touch) => {
        const item = taskById(ledger, task.id)
        if (item?.attempts === task.attempts && active(item)) {
          markTaskInterrupted(ledger, item)
          touch(parentID)
        }
      }, parentID)
      throw error
    } finally {
      rt.launches.delete(task.id)
    }
    const [root, config] = await Promise.all([state(), prefs()])
    return {
      id: task.id, replay: false, worker: routeName(task.route),
      ...(task.continuedFrom ? { continuedFrom: task.continuedFrom } : {}),
      slots: Math.max(0, config.maxParallel - root[parentID].tasks.filter(active).length),
    }
  }

  async function launch(input, tool, fix) {
    tool.signal?.throwIfAborted?.()
    const parentID = tool.sessionID
    const [root, before, currentPrefs] = await Promise.all([rootSession(parentID), state(), prefs()])
    tool.signal?.throwIfAborted?.()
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
    const afterReconcile = (await state())[parentID]
    const warmCandidate = !fix && input.continue_from
      ? afterReconcile?.tasks.find((item) => item.id === input.continue_from && !item.reviewOf && item.created && !item.superseded)
      : null
    const [inventory, native, child, warmSession, warmUsage, warmPriorReport, projectContext] = await Promise.all([
      models(),
      rootSession(parentID),
      original
        ? session(sessionOf(original)).catch((error) => {
            if (missing(error)) throw new PairError("The original worker session is no longer available. Start a new task.")
            throw error
          })
        : null,
      warmCandidate ? session(sessionOf(warmCandidate)).catch(() => null) : null,
      warmCandidate ? contextUsage(sessionOf(warmCandidate)) : undefined,
      warmCandidate && !warmCandidate.workerReport ? readWorkerReport(ctx, sessionOf(warmCandidate)) : "",
      !fix ? readProjectContext(root.location.directory) : "",
    ])
    modelRef(routeName(selected.pinned.lead), inventory, "Lead")
    const freshContextHash = !fix && projectContext ? await store.putContext(projectContext) : null
    let warmPriorScope = null
    let launchedID = null
    let task
    try {
      task = await store.mutate(async (ledger, touch) => {
        tool.signal.throwIfAborted()
        const config = await prefs()
        const record = ledger[parentID]
        assertLead(record, native, tool.agent)
        const tasks = record.tasks
        const repeated = replay(tasks)
        if (repeated) return repeated
        const existing = fix ? tasks.find((item) => item.id === input.task_id) : undefined
        if (fix && !existing) throw new PairError("Select a worker from this session.")
        // Resolve after permission prompts, in the same serialized section as save().
        const effectiveEffort = input.effort ?? (existing ? existing.effort : undefined)
        const workerRoute = resolveWorkerRoute(config, inventory, { effort: effectiveEffort, quick: !!input._quick, fix })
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
        const effectiveContextHash = canContinue ? (warmPrior.projectContextHash ?? null) : freshContextHash
        const nextTask = existing ?? {
          id,
          ...(canContinue ? { sessionID: warmSid, continuedFrom: warmPrior.id, previousIdle: warmSession.time.idle ?? 0 } : {}),
          ...plan.fields,
          spec: plan.spec,
          ...(effectiveContextHash ? { projectContextHash: effectiveContextHash } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          directory: native.location.directory, attempts: 0, fixes: 0, created: canContinue,
          route: workerRoute, note: record.pinned.workerNote, startedAt: Date.now(),
          needsReview: plan.fields.review === "independent",
        }
        if (canContinue) {
          if (!warmPrior.workerReport && warmPriorReport) warmPrior.workerReport = warmPriorReport
          warmPrior.superseded = true
          delete warmPrior.projectContextHash
          warmPriorScope = new Set([...(warmPrior.files ?? []), ...(warmPrior.inputs ?? [])])
        }
        if (existing) {
          if (child.parentID !== parentID || busy(child) || !sameDirectory(child.location.directory, nextTask.directory)) {
            throw new PairError("The original worker is active or no longer belongs to this task.")
          }
          resetTaskForFix(nextTask, {
            previousIdle: child.time.idle ?? 0,
            route: workerRoute,
            review: input.review,
            fromAuto: input.fromAuto,
            effort: input.effort,
          })
        } else tasks.push(nextTask)
        nextTask.messageID = `msg_pair${randomUUID().replaceAll("-", "")}`
        nextTask.status = "starting"
        nextTask.attempts++
        launchedID = nextTask.id
        rt.launches.set(nextTask.id, true)
        touch(parentID)
        return nextTask
      }, parentID)
    } catch (error) {
      if (launchedID) rt.launches.delete(launchedID)
      throw error
    }
    if (task.replay) return task
    const outlineCandidates = fix
      ? []
      : task.continuedFrom
        ? [...(task.inputs ?? []), ...task.files].filter((file) => !warmPriorScope?.has(file))
        : [...(task.inputs ?? []), ...task.files]
    const outline = outlineCandidates.length ? await symbolMap(task.directory, outlineCandidates) : ""
    const text = fix
      ? [
          `Pair repair (${task.key}, round ${task.fixes}):`,
          "", spec,
        ].join("\n")
      : [
          task.continuedFrom
            ? `New Pair contract "${task.key}" replaces the previous assignment and write scope. Refresh any facts that may have changed.`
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

  async function wait(id, signal, taskID, statusFn) {
    const started = Date.now()
    const joining = new Set(taskID ? [taskID] : [])
    while (true) {
      signal.throwIfAborted()
      const view = await statusFn(id, joining)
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

  async function waitAny(id, signal, taskIDs, statusFn) {
    const started = Date.now()
    const targetSet = new Set(taskIDs)
    while (true) {
      signal.throwIfAborted()
      await statusFn(id)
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

  async function block(tool, reason) {
    if (tool.agent !== workerAgent || !["scope", "decision", "environment"].includes(reason)) {
      throw new PairError("Only an active worker may report a blocker.")
    }
    return store.mutate((ledger, _touch, draft) => {
      const preview = workerFor(ledger, tool.sessionID)
      if (!preview || !active(preview)) throw new PairError("Worker is no longer active.")
      draft(rootOfTask(ledger, preview.id))
      const task = workerFor(ledger, tool.sessionID)
      task.blocker = reason
      return "Blocker recorded. Stop work and report what the Lead must resolve."
    })
  }

  return { allowRead, reconcile, cancelled, dispatch, launch, wait, waitAny, block }
}
