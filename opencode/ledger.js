import { realpathSync } from "node:fs"
import { open } from "node:fs/promises"
import { relative, resolve } from "node:path"
import { active, fileKey, projectContextRelPath } from "./policy.js"

export const ledgerKey = "sessions-v1"
const MAX_CHECK_OUTPUTS = 64

// Hot reload can leave an executor from the previous registration in flight.
// Keep ID-keyed coordination sets shared across reloads, while isolating
// serialization queues and bounded failure buffers per workspace directory
// so unrelated projects never block one another.
const runtimeKey = Symbol.for("pair-mode.opencode.coordinator.v2")
const registry = globalThis[runtimeKey] ??= {
  launches: new Map(),
  checking: new Set(),
  toggling: new Set(),
  workspaces: new Map(),
}

export function workspaceKey(directory) {
  let resolved
  try { resolved = realpathSync.native(resolve(directory)) }
  catch { resolved = resolve(directory) }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export function getWorkspaceQueues(directory) {
  const key = workspaceKey(directory)
  let ws = registry.workspaces.get(key)
  if (!ws) {
    ws = {
      tail: Promise.resolve(),
      checkTail: Promise.resolve(),
      checkOutputs: new Map(),
      storageEpoch: 0,
    }
    registry.workspaces.set(key, ws)
  }
  return ws
}

export function getRuntime(directory) {
  const ws = getWorkspaceQueues(directory)
  return {
    ws,
    launches: registry.launches,
    checking: registry.checking,
    toggling: registry.toggling,
    checkOutputs: ws.checkOutputs,
    serial(job) {
      const result = ws.tail.then(job)
      ws.tail = result.catch(() => {})
      return result
    },
    checkSerial(job) {
      const result = ws.checkTail.then(job)
      ws.checkTail = result.catch(() => {})
      return result
    },
    setCheckOutput(taskID, output) {
      boundedSet(ws.checkOutputs, taskID, output, MAX_CHECK_OUTPUTS)
    },
    clearCheckOutput(taskID) {
      ws.checkOutputs.delete(taskID)
    },
  }
}

export function boundedSet(map, key, value, maxSize) {
  if (!map.has(key) && map.size >= maxSize) {
    map.delete(map.keys().next().value)
  }
  map.set(key, value)
}

export const data = (response) => response && Object.hasOwn(response, "data") ? response.data : response
export const sessionOf = (task) => task.sessionID ?? task.id
export const busy = (session) => (session.time.busy ?? 0) > (session.time.idle ?? 0)
export const sameDirectory = (a, b) => {
  if (relative(a, b) === "") return true
  try {
    return relative(realpathSync.native(resolve(a)), realpathSync.native(resolve(b))) === ""
  } catch {
    return false
  }
}
export const allTasks = (ledger) => Object.values(ledger).flatMap((root) => root.tasks)
export const taskById = (ledger, id) => allTasks(ledger).find((task) => task.id === id)
export const rootOfTask = (ledger, taskID) => {
  for (const [rootID, root] of Object.entries(ledger)) {
    if (root?.tasks?.some((task) => task.id === taskID)) return rootID
  }
  return undefined
}
export const rootOfSession = (ledger, sessionID) => {
  for (const [rootID, root] of Object.entries(ledger)) {
    if (root?.tasks?.some((task) => sessionOf(task) === sessionID)) return rootID
  }
  return undefined
}
export const workerFor = (ledger, sessionID) => {
  const matches = allTasks(ledger).filter((task) => sessionOf(task) === sessionID)
  return matches.find(active) ?? matches.findLast((task) => !task.superseded) ?? matches.at(-1)
}
export const reserved = (task) => active(task) || registry.checking.has(task.id)
export const scope = (task) => [...task.paths, ...(task.readPaths ?? [])]
export const conflicts = (other, task) => other.paths.some((path) => scope(task).includes(path)) ||
  task.paths.some((path) => scope(other).includes(path))
export const claimed = (ledger, file) => allTasks(ledger).find((task) => reserved(task) && scope(task).includes(file))
export const routeName = (model) => `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
export const sameModel = (a, b) => a.providerID === b.providerID && a.id === b.id
export const missing = (error) => error?.status === 404 || error?.response?.status === 404 ||
  error?.type === "session.not-found" || error?._tag === "SessionNotFoundError"

export function invalidatePeerReview(task) {
  delete task.peer
  delete task.reviewID
}

export function markTaskQueued(task) {
  task.created = true
  task.status = "queued"
}

export function markTaskAccepted(task, { automatic, evidence }) {
  task.status = "accepted"
  task.acceptedAt = Date.now()
  task.automatic = automatic
  task.evidence = evidence
}

export function markTaskVerified(task, { revision, outputRevision, needsReview, outcome, results }) {
  task.revision = revision
  task.outputRevision = outputRevision
  task.needsReview = needsReview
  task.verification = { state: outcome, results }
}

export function resetTaskForFix(task, { previousIdle, route, review, fromAuto, effort }) {
  task.previousIdle = previousIdle
  task.route = route
  if (effort !== undefined) task.effort = effort
  task.fixes++
  // A manual Lead-authored fix after a passing peer review defaults to Lead
  // verification unless the Lead explicitly requests another independent review.
  if (review !== undefined) {
    task.review = review
    task.needsReview = review === "independent"
  } else if (!fromAuto && task.peer?.state === "pass") {
    task.review = "lead"
    task.needsReview = false
  }
  delete task.revision
  delete task.outputRevision
  delete task.verification
  delete task.blocker
  delete task.workerReport
  invalidatePeerReview(task)
  delete task.delivered
}

export function markTaskInterrupted(ledger, task) {
  task.status = "interrupted"
  if (task.reviewOf) {
    const owner = taskById(ledger, task.reviewOf)
    if (owner && (!owner.reviewID || owner.reviewID === task.id)) {
      owner.peer = { state: "incomplete" }
    }
  }
}

export function recoverTaskForVerify(task) {
  task.status = "review"
  delete task.revision
  delete task.outputRevision
  delete task.blocker
  invalidatePeerReview(task)
  task.verification = { state: "stale" }
}

export function budget(task, tasks, config) {
  const used = tasks.reduce((sum, item) => sum + (item.key === task.key ? item.attempts : 0), 0)
  const attemptsLeft = Math.max(0, config.maxAttempts - used)
  return { attemptsLeft, fixesLeft: Math.max(0, Math.min(config.maxFixes - task.fixes, attemptsLeft)) }
}

export function summary(task, tasks, config) {
  const { id, key, attempts, fixes, status, files, route, verification, request } = task
  return {
    id, key, status: registry.checking.has(id) ? "checking" : status, attempts, fixes,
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

export function usage(session) {
  return { cost: session.cost ?? null, tokens: session.tokens ?? null }
}

export function workerUsage(tasks) {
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

export function formatChecks(results) {
  if (!results?.length) return "none"
  return results.map(({ name, code, skipped, error }) =>
    `${name}=${skipped ? "skipped" : error || (code === 0 ? "pass" : `exit(${code})`)}`).join(", ")
}

export function extractAssistantText(messages) {
  if (!Array.isArray(messages)) return ""
  const last = messages.findLast((message) => message?.type === "assistant" || message?.type === "user")
  if (last?.type !== "assistant") return ""
  if (typeof last.content === "string") return last.content
  if (Array.isArray(last.content)) {
    return last.content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n")
  }
  return ""
}

export async function readWorkerReport(ctx, sessionID) {
  if (!ctx.session?.context) return ""
  try {
    const raw = extractAssistantText(data(await ctx.session.context({ sessionID })))
    return formatWorkerReport(raw, true)
  } catch {
    return ""
  }
}

export function formatWorkerReport(text, detail) {
  if (!text) return ""
  const max = detail ? 2400 : 500
  if (text.length <= max) return text
  const note = detail ? "\n… [truncated]\n" : "\n… [truncated; call pair_result(detail=true)]\n"
  const head = Math.floor((max - note.length) * 0.65)
  const tail = max - note.length - head
  return `${text.slice(0, head)}${note}${text.slice(-tail)}`
}

export function formatReviewDelta(delta) {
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

export async function readProjectContext(directory) {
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

export { hasActualChange, hasBehavioralCheck, isDocOnlyChange } from "./acceptance.js"
