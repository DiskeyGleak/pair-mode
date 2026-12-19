import { active, brief, PairError } from "./policy.js"
import { contract, digest } from "./contract.js"
import {
  allTasks, conflicts, hasActualChange, hasBehavioralCheck, isDocOnlyChange, reserved, workerUsage,
} from "./ledger.js"

function batchRequestId(batchID, key, explicit) {
  if (!batchID) return explicit
  const combined = `${batchID}-${key}`
  if (combined.length <= 64) return combined
  const hash = digest([batchID, key]).slice(0, 8)
  return `${batchID.slice(0, 24)}-${key.slice(0, 30)}-${hash}`
}

export function createBatcher({
  state, prefs, rootSession, assertLead, catalog, project, runner, verifier, yielder,
  statusFn, maybeCompactLead, leadContextHint,
}) {
  async function batch(input, tool) {
    const rootID = tool.sessionID
    const startSeq = yielder.currentUserSeq(rootID)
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
      const request_id = batchRequestId(batchID, item.task_key, item.request_id)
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

    // Reconcile stale active tasks in this root or overlapping external scopes
    // before checking freeSlots / external conflicts.
    const batchNodes = [...nodes.values()]
    const rootTasks = before[rootID]?.tasks ?? []
    const toReconcile = allTasks(before).filter((task) => active(task) &&
      (rootTasks.includes(task) || batchNodes.some((node) => conflicts(task, node.fields))))
    if (toReconcile.length) await runner.reconcile(toReconcile)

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
        await runner.wait(rootID, bgController.signal, taskID, statusFn)
        receipt = await verifier.result(rootID, { task_id: taskID }, bgTool)
      } else {
        receipt = await verifier.finish({ task_id: taskID }, bgTool)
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
            await verifier.accept(rootID, tool.agent, {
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
      try {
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
          const latestRootTasks = latestLedger[rootID]?.tasks ?? []
          let freeSlots = Math.max(0, config.maxParallel - latestRootTasks.filter(active).length)
          for (const node of nodes.values()) {
            if (statusByKey.get(node.key) !== "pending") continue
            if (!node.after.every((dep) => statusByKey.get(dep) === "done")) continue
            const isReplay = !!(node.fields.request && latestRootTasks.some((item) => item.request === node.fields.request))
            if (!isReplay && freeSlots <= 0) continue
            if (overlapsRunning(node.fields)) continue
            // Check external active file claims so we don't collide with tasks outside the batch
            const extConflict = !isReplay && allTasks(latestLedger).some((item) => reserved(item) && conflicts(item, node.fields))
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
              const launched = await runner.launch(launchInput, bgTool, false)
              statusByKey.set(node.key, "running")
              taskIdByKey.set(node.key, launched.id)
              runningFields.set(node.key, node.fields)
              if (!launched.replay) freeSlots--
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
      } finally {
        // Prevent unhandled promise rejections if runBatch exits early (e.g. mid-loop abort).
        for (const promise of inFlight.values()) promise.catch(() => {})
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
        finished ? await verifier.checkIntegration(integrationChecks, batchTaskIds, bgTool) :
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

    return yielder.awaitOrYield(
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
          await yielder.notifyBackground(rootID, `Background pair_batch failed${batchID ? ` (${batchID})` : ""}`, { error: error.message })
        } else {
          if (batchSummary.ok && batchSummary.contextHint) await maybeCompactLead(rootID)
          const s = batchSummary.totals
          await yielder.notifyBackground(
            rootID,
            `Background pair_batch finished (${s.accepted}/${s.total} accepted${s.needsAttention ? `, ${s.needsAttention} need attention` : ""}${batchSummary.integration ? `, integration: ${batchSummary.integration.state}` : ""})`,
            batchSummary,
          )
        }
      },
      startSeq,
    )
  }

  return { batch }
}
