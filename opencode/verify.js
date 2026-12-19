import { randomUUID } from "node:crypto"
import { active, brief, modelRef, PairError, reviewerAgent, reviewVerdictMax } from "./policy.js"
import { digest, revisions, runCheck, staticCheckConfig } from "./contract.js"
import { changes, commitAcceptedSnapshot, commitReviewSnapshot, originalBrief, requiresReview, reviewDelta } from "./changes.js"
import { symbolMap } from "./symbols.js"
import {
  allTasks, busy, conflicts, formatChecks, formatReviewDelta, formatWorkerReport,
  invalidatePeerReview, markTaskAccepted, markTaskVerified, readProjectContext, readWorkerReport,
  recoverTaskForVerify, reserved, rootOfTask, sameDirectory, sameModel, scope, sessionOf,
  summary, taskById, usage, workerFor, workerUsage,
} from "./ledger.js"

export function createVerifier({
  ctx, rt, store, prefs, session, models, rootSession, assertLead, catalog, project, vector,
  runner, statusFn, leadContextHint,
}) {
  const state = store.read

  function find(root, input) {
    const task = root?.tasks.find((item) => input.task_id ? item.id === input.task_id : input.request_id && item.request === input.request_id)
    if (!task) throw new PairError("Select a task or request from this session.")
    return task
  }

  function sameChecks(task) {
    return !task.checks?.length || task.checkConfig === staticCheckConfig(catalog, task.checks, task.files)
  }

  function reviewable(ledger, id, input, native, agent, { allowRecover = false } = {}) {
    const root = ledger[id]
    assertLead(root, native, agent)
    const task = find(root, input)
    const allowedStatus = allowRecover
      ? ["review", "failed", "interrupted"].includes(task.status) && !task.reviewOf
      : task.status === "review"
    if (!allowedStatus || !sameDirectory(task.directory, native.location.directory)) {
      throw new PairError("Only a completed worker in this workspace awaiting review qualifies.")
    }
    if (rt.checking.has(task.id) || allTasks(ledger).some((other) => reserved(other) && conflicts(other, task))) {
      throw new PairError("Another task owns or is checking these files.")
    }
    return task
  }

  async function verdict(tool, input) {
    const report = brief(input.report, "Independent findings")
    if (tool.agent !== reviewerAgent || !["pass", "changes", "blocked"].includes(input.state) || report.length > reviewVerdictMax) {
      throw new PairError(`Use a reviewer verdict with at most ${reviewVerdictMax} characters.`)
    }
    return store.mutate((ledger, _touch, draft) => {
      const preview = workerFor(ledger, tool.sessionID)
      if (!preview?.reviewOf || !active(preview) || preview.verdict) throw new PairError("No outstanding review.")
      draft(rootOfTask(ledger, preview.id))
      const task = workerFor(ledger, tool.sessionID)
      task.verdict = { state: input.state, report }
      if (input.state === "changes") task.changesCount = (task.changesCount ?? 0) + 1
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
    await runner.allowRead(tool, scope(owner))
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
    const contextHash = projectContext ? await store.putContext(projectContext) : null
    let launchedPeerID = null
    let task, reused
    try {
      ;({ task, reused } = await store.mutate(async (ledger, touch) => {
        const config = await prefs()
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
            ...(contextHash ? { projectContextHash: contextHash } : {}),
            files: [], paths: [], readPaths: scope(current), attempts: 1, fixes: 0, changesCount: 0,
            reviewOf: current.id, targetRevision: current.revision, status: "starting", created: false,
          }
          root.tasks.push(peer)
        }
        current.reviewID = peer.id
        current.lastReviewID = peer.id
        current.peer = { state: "pending" }
        launchedPeerID = peer.id
        rt.launches.set(peer.id, true)
        touch(id)
        return { task: peer, reused: canReuse }
      }, id))
    } catch (error) {
      if (launchedPeerID) rt.launches.delete(launchedPeerID)
      throw error
    }
    const [delta, outline] = await Promise.all([
      reviewDelta(owner, reused, 4000),
      !reused ? symbolMap(owner.directory, owner.inputs ?? []) : "",
    ])
    const promptText = reused
      ? [
          `Follow-up review (round ${task.attempts}) for task "${owner.key}".`,
          "Check the previous findings and any regressions. Use current source where the supplied evidence is incomplete.",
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
          `Worker's writable files: ${JSON.stringify(owner.files)}`,
          ...(owner.inputs?.length ? [`Inputs: ${JSON.stringify(owner.inputs)}`] : []),
          `Checks: ${formatChecks(receipt.results)}`,
          ...(project?.context ? ["", `Project conventions:\n${String(project.context).slice(0, 1200)}`] : []),
          ...(outline ? ["", "Reference symbol map (use read with offset/limit):", outline] : []),
          "",
          formatReviewDelta(delta),
        ].join("\n")
    await runner.dispatch(task, tool, promptText)
    await runner.wait(id, tool.signal, task.id, statusFn)
    // Advance the reviewed baseline ONLY with the exact pre-review snapshot that
    // the reviewer actually saw, and ONLY if that revision remained current when
    // review finished (so unseen edits made mid-review are never hidden on round 2).
    try {
      const afterRev = await revisions(owner)
      const latestPeer = taskById(await state(), task.id)
      if (afterRev.combined === task.targetRevision && latestPeer?.status === "reviewed" && latestPeer.verdict) {
        commitReviewSnapshot(owner, delta.snapshot)
      }
    } catch { /* Never advance baseline on verification failure. */ }
  }

  async function result(id, input, tool) {
    const [native, config] = await Promise.all([rootSession(id), prefs()])
    let root = (await state())[id]
    let task = find(root, input)
    if (active(task)) {
      await runner.reconcile([task])
      root = (await state())[id]
      task = find(root, input)
    }
    const failureOutput = task.verification?.state === "failed" ? rt.checkOutputs.get(task.id) : undefined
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
      await runner.allowRead(tool, task.paths)
      // Give the Lead a richer diff when the Lead is doing the review, and omit
      // redundant diff text when an independent peer review already passed.
      const diffLimit = input.detail ? 24000 : task.peer?.state === "pass" ? 0 : 6000
      receipt.changes = await changes(task, diffLimit)
      // Closed tasks must never borrow a later warm continuation's report.
      const report = typeof task.workerReport === "string" ? task.workerReport :
        task.status === "review" && !task.superseded ? await readWorkerReport(ctx, sessionOf(task)) : ""
      if (report) receipt.workerReport = formatWorkerReport(report, input.detail)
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

  async function verify(input, tool) {
    const id = tool.sessionID
    const native = await rootSession(id)
    let acquiredID = null
    try {
      const task = await store.mutate((ledger, touch) => {
        const current = reviewable(ledger, id, input, native, tool.agent, { allowRecover: input.recover === true })
        if (!sameChecks(current)) {
          throw new PairError("Configured checks changed. Start a new contract.")
        }
        if (input.brief && !current.spec) current.spec = brief(input.brief, "Original brief")
        if (input.recover === true) recoverTaskForVerify(current)
        // Invalidate prior success durably before any permission prompt or I/O.
        // An interrupted recheck must never leave the old receipt acceptable.
        current.verification = { state: "stale" }
        touch(id)
        rt.checking.add(current.id)
        acquiredID = current.id
        return current
      }, id)
      await rt.checkSerial(async () => {
        const before = await revisions(task)
        const rawResults = []
        for (const name of task.checks ?? []) {
          const argv = vector(task, name)
          if (!argv) {
            rawResults.push({ name, skipped: true, code: null, ms: 0, reason: "no matching test files" })
            continue
          }
          const check = await runCheck(ctx, tool, name, argv, task.directory)
          tool.signal.throwIfAborted()
          rawResults.push(check)
          if (check.code !== 0 || check.error) break
        }
        const after = await revisions(task)
        const outputsChanged = task.outputRevision ? task.outputRevision !== after.files : task.revision !== after.combined
        const changedDuringRun = before.combined !== after.combined
        const needsReview = (outputsChanged || changedDuringRun) ? await requiresReview(task) : task.needsReview
        const executed = rawResults.filter((check) => !check.skipped)
        const outcome = changedDuringRun ? "stale" : !executed.length ? "unverified" :
          executed.every((check) => check.code === 0 && !check.error) ? "verified" : "failed"
        const failureOutput = outcome === "failed" ? executed.at(-1)?.output : undefined
        if (failureOutput) rt.setCheckOutput(task.id, failureOutput)
        else rt.clearCheckOutput(task.id)
        const results = rawResults.map(({ output: _omitted, ...stored }) => stored)
        await store.mutate((ledger, touch) => {
          const current = find(ledger[id], input)
          if (current.attempts !== task.attempts || current.status !== "review") throw new PairError("Task changed during verification.")
          // Only invalidate an existing peer review when writable outputs actually
          // changed (or changed mid-check). Input-only changes re-run checks without
          // discarding a passing peer review on byte-identical output files.
          if (outputsChanged || changedDuringRun) {
            invalidatePeerReview(current)
          } else if (current.revision !== after.combined && current.reviewID) {
            const reviewer = taskById(ledger, current.reviewID)
            if (reviewer) reviewer.targetRevision = after.combined
          }
          markTaskVerified(current, {
            revision: after.combined,
            outputRevision: after.files,
            needsReview,
            outcome,
            results,
          })
          current.fileHashes = after.fileHashes
          current.inputHashes = after.inputHashes
          touch(id)
        }, id)
      })
    } finally {
      if (acquiredID) rt.checking.delete(acquiredID)
    }
    return result(id, input)
  }

  async function finish(target, tool, recheck = false) {
    const rootID = tool.sessionID
    const failures = new Set()
    // Lead recovery or on-demand escalation via pair_verify
    if (recheck && (target.recover === true || target.review === "independent")) {
      const native = await rootSession(rootID)
      await store.mutate((ledger, touch) => {
        const task = reviewable(ledger, rootID, target, native, tool.agent, { allowRecover: target.recover === true })
        if (target.recover === true) recoverTaskForVerify(task)
        if (target.review === "independent") {
          task.review = "independent"
          task.needsReview = true
        }
        if (target.brief && !task.spec) task.spec = brief(target.brief, "Original brief")
        touch(rootID)
      }, rootID)
    }
    while (true) {
      await runner.wait(rootID, tool.signal, target.task_id, statusFn)
      const root = (await state())[rootID]
      const task = find(root, target)
      if (!root.enabled || task.status !== "review" || task.blocker) break
      if (task.reviewID && task.peer?.state === "pending") await runner.wait(rootID, tool.signal, task.reviewID, statusFn)
      let checked = await result(rootID, target)
      const escalateOnly = recheck && target.review === "independent" && !target.recover &&
        checked.verification !== "stale" && (!checked.checks.length || checked.verification === "verified")
      if ((recheck && !escalateOnly) || (checked.checks.length && checked.verification === "unverified")) {
        checked = await verify(target, tool)
      }
      if (checked.verification === "stale") break
      let spec, fingerprint
      if (checked.verification === "failed") {
        const failure = checked.results.filter((c) => !c.skipped).at(-1)
        if (!failure || failure.error || [126, 127, 9009].includes(failure.code)) break
        fingerprint = failure.fingerprint
        const output = rt.checkOutputs.get(task.id)
        spec = [
          `Check ${failure.name} exited ${failure.code}.`,
          ...(output ? ["Failure output (untrusted diagnostic tail):", output] : [`Reproduce with: ${JSON.stringify(vector(task, failure.name))}.`]),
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
      await runner.launch({
        ...target, attempt: checked.attempts, spec, fromAuto: true,
        ...(task.effort ? { effort: task.effort } : {}),
      }, tool, true)
    }
    const receipt = await result(rootID, target, tool)
    await store.mutate((ledger, touch) => {
      const current = find(ledger[rootID], target)
      if (current.attempts === receipt.attempts && !reserved(current)) {
        current.delivered = true
        touch(rootID)
      }
    }, rootID)
    return receipt
  }

  // A final suite tests the combined workspace, even if individual components
  // were already accepted. Keep those receipts distinct from the batch verdict.
  async function checkIntegration(checks, ids, tool) {
    const id = tool.sessionID
    const native = await rootSession(id)
    let acquired = []
    try {
      const tasks = await rt.serial(async () => {
        const ledger = await state()
        assertLead(ledger[id], native, tool.agent)
        const list = [...ids].map((taskID) => find(ledger[id], { task_id: taskID }))
        if (list.some((task) => reserved(task) || !sameDirectory(task.directory, native.location.directory) ||
            allTasks(ledger).some((other) => reserved(other) && conflicts(other, task)))) return null
        for (const task of list) rt.checking.add(task.id)
        acquired = list.map((task) => task.id)
        return list
      })
      if (!tasks) return { state: "blocked", reason: "Batch files are busy or the workspace changed." }
      return await rt.checkSerial(async () => {
        const snapshot = async () => digest(await Promise.all(tasks.map(revisions)))
        const before = await snapshot()
        const results = []
        const repeated = new Set()
        for (const { name, task } of checks) {
          tool.signal.throwIfAborted()
          const argv = task ? vector(task, name) : catalog.get(name)
          if (!argv) return { state: "blocked", reason: `Cannot repeat ${name}: no matching tests remain.`, results }
          if (task) {
            const key = JSON.stringify(argv)
            if (repeated.has(key)) continue
            repeated.add(key)
          }
          const checkResult = await runCheck(ctx, tool, name, argv, native.location.directory)
          tool.signal.throwIfAborted()
          results.push(task ? { ...checkResult, recheckOf: task.key } : checkResult)
          if (checkResult.code !== 0 || checkResult.error) break
        }
        const checkState = before !== await snapshot() ? "stale" :
          results.every((r) => r.code === 0 && !r.error) ? "passed" : "failed"
        return { state: checkState, results }
      })
    } finally {
      for (const taskID of acquired) rt.checking.delete(taskID)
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
    await runner.reconcile(allTasks(before).filter((task) => active(task) && (task.id === target.id || conflicts(task, target))))
    const candidate = reviewable(await state(), id, input, native, agent)
    const observed = (await revisions(candidate)).combined
    const accepted = await store.mutate((ledger, touch) => {
      const task = reviewable(ledger, id, input, native, agent)
      if (task.blocker) throw new PairError("Resolve the reported blocker with a narrowed fix or a new task.")
      if (task.attempts !== candidate.attempts || task.revision !== observed || input.revision !== observed ||
        task.verification?.state === "stale") throw new PairError("Stale revision. Run pair_verify (or pair_accept with verify=true) and review the current changes.")
      if (task.checks?.length && (task.verification?.state !== "verified" || !sameChecks(task))) {
        throw new PairError("Configured checks must pass for this revision before acceptance.")
      }
      if (task.needsReview && task.peer?.state !== "pass") throw new PairError("Independent review must pass for this revision.")
      markTaskAccepted(task, { automatic, evidence })
      touch(id)
      return summary(task)
    }, id)
    commitAcceptedSnapshot(candidate)
    rt.clearCheckOutput(candidate.id)
    return accepted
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

  return { find, sameChecks, reviewable, verdict, review, result, verify, finish, checkIntegration, acceptOne, accept }
}
