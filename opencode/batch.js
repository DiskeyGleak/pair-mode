import { active, brief, PairError } from "./policy.js"
import { contract, digest, fileDigests, isPythonTestFile } from "./contract.js"
import { evaluateBatchAcceptance, passedChecks } from "./acceptance.js"
import { combinedChanges } from "./changes.js"
import { allTasks, conflicts, formatChecks, formatWorkerReport, reserved, scope, workerUsage } from "./ledger.js"

function batchRequestId(batchID, key, explicit) {
  if (!batchID) return explicit
  const combined = `${batchID}-${key}`
  if (combined.length <= 64) return combined
  const hash = digest([batchID, key]).slice(0, 8)
  return `${batchID.slice(0, 24)}-${key.slice(0, 30)}-${hash}`
}

export function createBatcher({
  state, prefs, rootSession, assertLead, catalog, project, runner, verifier, yielder,
  statusFn,
}) {
  async function batch(input, tool) {
    const rootID = tool.sessionID
    const startSeq = yielder.currentUserSeq(rootID)
    tool.signal?.throwIfAborted?.()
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
    tool.signal?.throwIfAborted?.()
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
    // Cycle detection and topological order (Kahn sort)
    const indegree = new Map([...nodes.values()].map((n) => [n.key, n.after.length]))
    const dependents = new Map([...nodes.keys()].map((k) => [k, []]))
    for (const node of nodes.values()) {
      for (const dep of node.after) dependents.get(dep).push(node.key)
    }
    const queue = [...indegree.entries()].filter(([, d]) => d === 0).map(([k]) => k)
    const topoOrder = []
    while (queue.length) {
      const k = queue.shift()
      topoOrder.push(k)
      for (const next of dependents.get(k)) {
        const d = indegree.get(next) - 1
        indegree.set(next, d)
        if (d === 0) queue.push(next)
      }
    }
    if (topoOrder.length !== nodes.size) throw new PairError("Batch task dependencies contain a cycle.")

    // Transitive descendants for each node (used to recognize intentional downstream
    // writers superseding an upstream task's accepted revision on batch replay).
    const descendantsByKey = new Map()
    for (const key of [...topoOrder].reverse()) {
      const desc = new Set()
      for (const child of dependents.get(key)) {
        desc.add(child)
        for (const grand of descendantsByKey.get(child) ?? []) desc.add(grand)
      }
      descendantsByKey.set(key, desc)
    }

    // Reconcile stale active tasks in this root or overlapping external scopes
    // before checking freeSlots / external conflicts.
    const batchNodes = [...nodes.values()]
    const rootTasks = before[rootID]?.tasks ?? []
    const toReconcile = allTasks(before).filter((task) => active(task) &&
      (rootTasks.includes(task) || batchNodes.some((node) => conflicts(task, node.fields))))
    if (toReconcile.length) await runner.reconcile(toReconcile)
    tool.signal?.throwIfAborted?.()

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

    const cascadeSkips = () => {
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
    }

    // Determine whether a replayed accepted task whose live revision looks stale
    // was legitimately superseded by already-accepted downstream writer(s) in this batch.
    const isSupersededByDownstreamAccepted = async (node, taskID) => {
      const ledger = await state()
      const tasks = ledger[rootID]?.tasks ?? []
      const raw = tasks.find((t) => t.id === taskID)
      if (!raw || raw.status !== "accepted" || raw.blocker || raw.verification?.state === "failed") return false

      const downstreamAccepted = []
      for (const depKey of descendantsByKey.get(node.key) ?? []) {
        const depNode = nodes.get(depKey)
        if (!depNode?.fields.request) continue
        const depTask = tasks.find((t) => t.request === depNode.fields.request && t.fingerprint === depNode.fields.fingerprint)
        if (depTask?.status === "accepted") downstreamAccepted.push(depNode)
      }
      if (!downstreamAccepted.length) return false

      const coveredPaths = new Set(downstreamAccepted.flatMap((d) => d.fields.paths))
      const allRel = [...node.fields.files, ...(node.fields.inputs ?? [])]
      const allAbs = [...node.fields.paths, ...(node.fields.readPaths ?? [])]
      const storedHashes = { ...(raw.fileHashes ?? {}), ...(raw.inputHashes ?? {}) }
      if (!Object.keys(storedHashes).length) {
        // Fallback if task predates per-file hashes: require downstream writers to cover every writable file
        return node.fields.paths.every((p) => coveredPaths.has(p))
      }
      const live = await fileDigests(native.location.directory, allRel, allAbs)
      for (const absPath of allAbs) {
        if (!Object.hasOwn(storedHashes, absPath)) continue
        if (live.get(absPath) !== storedHashes[absPath] && !coveredPaths.has(absPath)) {
          return false
        }
      }
      return true
    }

    const bgController = new AbortController()
    if (tool.signal?.aborted) bgController.abort()
    const bgTool = { ...tool, signal: bgController.signal }

    const executeNode = async (node, taskID, replay) => {
      let receipt
      if (replay) {
        const existingTask = (await state())[rootID]?.tasks.find((t) => t.id === taskID)
        if (existingTask && (existingTask.status === "accepted" || existingTask.delivered)) {
          await runner.wait(rootID, bgController.signal, taskID, statusFn)
          receipt = await verifier.result(rootID, { task_id: taskID }, bgTool)
        } else {
          receipt = await verifier.finish({ task_id: taskID }, bgTool)
        }
      } else {
        receipt = await verifier.finish({ task_id: taskID }, bgTool)
      }

      // A previously accepted task whose files became stale only counts as ok if
      // every changed path was legitimately superseded by an accepted downstream
      // writer in this exact batch.
      let ok = receipt.status === "accepted" && receipt.verification !== "stale"
      let supersededByBatch = false
      if (!ok && replay && receipt.status === "accepted" && receipt.verification === "stale") {
        if (await isSupersededByDownstreamAccepted(node, taskID)) {
          ok = true
          supersededByBatch = true
        }
      }

      let autoAccepted = false
      if (!ok && receipt.status === "review" && !receipt.blocker && receipt.verification !== "stale") {
        const decision = evaluateBatchAcceptance({ receipt, autoAccept })
        if (autoAccept) {
          if (decision.eligible) {
            await verifier.accept(rootID, tool.agent, {
              task_id: receipt.id,
              revision: receipt.revision,
              evidence: decision.evidence,
            }, true)
            receipt.status = "accepted"
            receipt.automatic = true
            autoAccepted = true
            ok = true
          } else {
            receipt.next ??= `Not auto-accepted: ${decision.reason}. Inspect the diff and verify the requested behavior before pair_accept.`
          }
        } else if (decision.ready) {
          ok = true
        }
      }
      return { key: node.key, receipt, ok, autoAccepted, supersededByBatch }
    }

    const runBatch = async () => {
      try {
        while (true) {
          bgController.signal.throwIfAborted()
          cascadeSkips()

          const [latestLedger, config] = await Promise.all([state(), prefs()])
          const latestRootTasks = latestLedger[rootID]?.tasks ?? []
          let freeSlots = Math.max(0, config.maxParallel - latestRootTasks.filter(active).length)
          for (const node of nodes.values()) {
            if (stopOnFailure && anyFailed) break
            if (statusByKey.get(node.key) !== "pending") continue
            if (!node.after.every((dep) => statusByKey.get(dep) === "done")) continue
            const isReplay = !!(node.fields.request && latestRootTasks.some((item) => item.request === node.fields.request))
            if (!isReplay && freeSlots <= 0) continue
            if (overlapsRunning(node.fields)) continue
            // Check external active file claims so we don't collide with tasks outside the batch
            const extConflict = !isReplay && allTasks(latestLedger).some((item) => reserved(item) && conflicts(item, node.fields))
            if (extConflict) continue
            // When auto_accept=false, block only tasks that would WRITE to a file
            // covered by an already-finished unaccepted batch task (read-only consumers
            // listing producer outputs in `inputs` are allowed).
            if (!autoAccept) {
              const unacceptedOverlap = [...resultsByKey.entries()].find(([doneKey, res]) => {
                if (res?.receipt?.status !== "review") return false
                const doneNode = nodes.get(doneKey)
                return doneNode && scope(doneNode.fields).some((path) => node.fields.paths.includes(path))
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
              if (stopOnFailure) break
            }
          }

          if (stopOnFailure && anyFailed) cascadeSkips()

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

      // Final workspace integrity check: compute the expected final hash per file
      // across all succeeded tasks in topological order (so intentional downstream
      // writers supersede earlier writers) and detect any external edits that occurred
      // between an earlier task's acceptance and batch completion.
      const ledgerAtEnd = (await state())[rootID]
      const finalExpected = new Map() // absPath -> { rel, hash, ownerKey }
      for (const key of topoOrder) {
        if (statusByKey.get(key) !== "done") continue
        const res = resultsByKey.get(key)
        if (res?.supersededByBatch) continue
        const taskID = taskIdByKey.get(key)
        const raw = ledgerAtEnd?.tasks.find((t) => t.id === taskID)
        const node = nodes.get(key)
        if (!raw || !node) continue
        const storedFiles = raw.fileHashes ?? {}
        for (let i = 0; i < node.fields.paths.length; i++) {
          const abs = node.fields.paths[i]
          if (Object.hasOwn(storedFiles, abs)) {
            finalExpected.set(abs, { rel: node.fields.files[i], hash: storedFiles[abs], ownerKey: key })
          }
        }
        const storedInputs = raw.inputHashes ?? {}
        for (let i = 0; i < (node.fields.readPaths ?? []).length; i++) {
          const abs = node.fields.readPaths[i]
          if (Object.hasOwn(storedInputs, abs) && !finalExpected.has(abs)) {
            finalExpected.set(abs, { rel: node.fields.inputs[i], hash: storedInputs[abs], ownerKey: key })
          }
        }
      }

      const staleOwnerKeys = new Set()
      if (finalExpected.size) {
        const rels = [...finalExpected.values()].map((entry) => entry.rel)
        const abss = [...finalExpected.keys()]
        try {
          const live = await fileDigests(native.location.directory, rels, abss)
          for (const [abs, expected] of finalExpected.entries()) {
            if (live.get(abs) !== expected.hash) staleOwnerKeys.add(expected.ownerKey)
          }
        } catch {
          for (const expected of finalExpected.values()) staleOwnerKeys.add(expected.ownerKey)
        }
      }

      // Task acceptance releases dependencies. The Lead still needs the checks
      // and the authors' limitations to judge the result against the user request.
      const accepted = []
      const needsAttention = []
      const skipped = []
      const batchTaskIds = new Set(taskIdByKey.values())
      const finalChecks = integrationChecks.map((name) => ({ name }))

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
        const evidence = {
          checks: formatChecks(r.results),
          ...(r.workerReport ? { workerReport: r.workerReport } : {}),
        }
        const becameStale = staleOwnerKeys.has(node.key)
        if (r.status === "accepted" && res.ok && !becameStale) {
          // A later writer can invalidate an earlier check. Without
          // a selected final suite, repeat just the affected behavioral checks.
          const task = ledgerAtEnd.tasks.find((t) => t.id === r.id)
          const hashes = { ...task.fileHashes, ...task.inputHashes }
          const superseded = res.supersededByBatch || Object.entries(hashes).some(([path, hash]) =>
            finalExpected.has(path) && finalExpected.get(path).hash !== hash)
          if (superseded && !integrationChecks.length) {
            for (const { name } of passedChecks(r.results)) {
              if (name !== "python-syntax") finalChecks.push({ name, task })
            }
          }
          accepted.push({
            id: r.id, key: r.key, status: "accepted", attempts: r.attempts, fixes: r.fixes,
            verification: superseded ? "superseded" : r.verification,
            ...(r.peer ? { peer: r.peer } : {}),
            ...(r.reviewer?.report ? { reviewerReport: formatWorkerReport(r.reviewer.report) } : {}),
            ...(r.continuedFrom ? { continuedFrom: r.continuedFrom } : {}),
            files: r.changes?.files ?? r.files,
            ...evidence,
          })
        } else {
          needsAttention.push({
            id: r.id, key: r.key, status: r.status, attempts: r.attempts, fixes: r.fixes,
            fixesLeft: r.fixesLeft, verification: becameStale ? "stale" : r.verification, revision: r.revision,
            ...(r.blocker ? { blocker: r.blocker } : {}),
            ...(r.peer ? { peer: r.peer, reviewer: r.reviewer } : {}),
            ...(r.failureOutput ? { failureOutput: r.failureOutput } : {}),
            ...evidence,
            ...(r.changes ? { changes: r.changes } : {}),
            ...(becameStale
              ? { next: "A file changed after verification. Inspect the current workspace and verify the corrected result." }
              : r.next ? { next: r.next } : {}),
          })
        }
      }

      const finished = [...statusByKey.values()].every((status) => status === "done") && staleOwnerKeys.size === 0
      const integration = !finalChecks.length ? undefined :
        finished ? await verifier.checkIntegration(finalChecks, batchTaskIds, bgTool) :
        staleOwnerKeys.size
          ? { state: "stale", reason: "Accepted batch files changed externally before integration." }
          : { state: "skipped", reason: "Resolve incomplete tasks before integration." }
      const finalLedger = (await state())[rootID]
      const batchWorkers = (finalLedger?.tasks ?? []).filter((t) => batchTaskIds.has(t.id) || batchTaskIds.has(t.reviewOf))
      const ready = finished && (!integration || integration.state === "passed")
      const allAccepted = accepted.length === nodes.size
      const changes = finished ? combinedChanges(batchWorkers.filter((t) => !t.reviewOf)) : undefined
      const files = changes?.files ?? [...resultsByKey.values()].flatMap((res) => res.receipt?.changes?.files ?? [])
      const newPythonTests = new Set(files.filter((f) => f.created && isPythonTestFile(f.file)).map((f) => f.file))
      return {
        ok: allAccepted && ready,
        ...(batchID ? { batch_id: batchID } : {}),
        leadReview: {
          state: ready ? "required" : "blocked",
          next: ready
            ? "Compare the combined changes, checks and caveats with the original user request before accepting the milestone."
            : "Resolve outstanding tasks or integration failures, then review the corrected milestone.",
          integration: integration?.state ?? "not_run",
          ...(interfaces ? { agreedInterfaces: interfaces } : {}),
          ...(changes ? { changes } : {}),
          ...(newPythonTests.size > 1 ? { testLayout: "Check whether these new Python test files belong in an existing suite." } : {}),
        },
        ...(integration ? { integration } : {}),
        totals: {
          total: nodes.size,
          accepted: accepted.length,
          needsAttention: needsAttention.length,
          skipped: skipped.length,
          filesChanged: new Set(files.map((f) => f.file)).size,
          added: files.reduce((sum, f) => sum + (f.added ?? 0), 0),
          removed: files.reduce((sum, f) => sum + (f.removed ?? 0), 0),
          newPythonTestFiles: newPythonTests.size,
          usage: workerUsage(batchWorkers),
        },
        accepted,
        ...(needsAttention.length ? { needsAttention } : {}),
        ...(skipped.length ? { skipped } : {}),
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
          const s = batchSummary.totals
          await yielder.notifyBackground(
            rootID,
            `Background pair_batch finished (${s.accepted}/${s.total} accepted${s.needsAttention ? `, ${s.needsAttention} need attention` : ""}${batchSummary.integration ? `, integration: ${batchSummary.integration.state}` : ""}). Lead review ${batchSummary.leadReview.state}.`,
            batchSummary,
          )
        }
      },
      startSeq,
    )
  }

  return { batch }
}
