import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { open } from "node:fs/promises"
import { boundedSet } from "./ledger.js"
import { fileScope } from "./policy.js"

// Keep pre-task text out of the durable ledger. Losing the cache must never
// turn an unknown baseline into an empty diff or a passing review.
const snapshots = new Map()
const maxBytes = 512 * 1024

async function hashOpaque(path) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

async function snapshot(task) {
  let remaining = maxBytes
  const contents = []
  for (const [index, file] of task.files.entries()) {
    let handle
    let path
    try {
      ;[path] = fileScope(task.directory, [file])
      if (path !== task.paths[index]) {
        contents.push({ kind: "unknown" })
        continue
      }
      handle = await open(path, "r")
      const { size } = await handle.stat()
      if (size > remaining) {
        await handle.close()
        handle = undefined
        contents.push({ kind: "opaque", hash: await hashOpaque(path) })
        continue
      }
      remaining -= size
      const buffer = Buffer.alloc(size + 1)
      const { bytesRead } = await handle.read(buffer)
      if (bytesRead !== size) {
        contents.push({ kind: "unknown" })
        continue
      }
      const slice = buffer.subarray(0, size)
      if (slice.includes(0)) {
        contents.push({ kind: "opaque", hash: createHash("sha256").update(slice).digest("hex") })
        continue
      }
      try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(slice)
        contents.push({ kind: "text", text })
      } catch {
        contents.push({ kind: "opaque", hash: createHash("sha256").update(slice).digest("hex") })
      }
    } catch (error) {
      contents.push(error.code === "ENOENT" ? { kind: "absent" } : { kind: "unknown" })
    } finally { await handle?.close() }
  }
  return contents
}

export async function capture(task, spec) {
  boundedSet(snapshots, task.id, { before: await snapshot(task), reviewed: null, spec }, 32)
}

export function commitReviewSnapshot(task, reviewed) {
  if (!reviewed) return
  const existing = snapshots.get(task.id)
  if (existing) {
    existing.reviewed = reviewed
  } else {
    boundedSet(snapshots, task.id, { before: null, reviewed, spec: task.spec }, 32)
  }
}

export async function captureReview(task) {
  commitReviewSnapshot(task, await snapshot(task))
}

export const forget = (id) => snapshots.delete(id)
export const originalBrief = (id) => snapshots.get(id)?.spec
const reviewedContents = (task, base) =>
  base?.latest && base.latest.revision === task.revision ? base.latest.contents : undefined

// Keep only the two sides of the reviewed diff in the bounded memory cache.
// A later writer (including a warm continuation) must not change this receipt.
export function commitAcceptedSnapshot(task) {
  const base = snapshots.get(task.id)
  // Refresh its position so older, unaccepted receipts cannot displace the
  // first task of a batch as soon as the second task starts.
  forget(task.id)
  if (reviewedContents(task, base)) snapshots.set(task.id, { before: base.before, latest: base.latest })
}

export async function requiresReview(task) {
  if (task.needsReview || task.review === "independent") return true
  if (task.review !== "auto") return false
  const delta = await changes(task, 0)
  const code = delta.files?.filter(({ file }) => !/\.(md|txt|rst)$/i.test(file))
  if (!code || code.some(({ unavailable }) => unavailable)) return true
  const churn = code.reduce((sum, { added, removed }) => sum + added + removed, 0)
  const hasBehavioralCheck = (task.checks ?? []).some((name) => name !== "python-syntax")
  return code.length >= 4 || churn >= 150 || (!hasBehavioralCheck && churn >= 80)
}

// Patience LIS anchor matching: find the longest strictly-increasing subsequence
// of unique lines common to both sides, then trim common edges in each gap.
// Bounded O(n log n) and immune to single moved lines turning into full rewrites.
function unique(items) {
  const positions = new Map()
  items.forEach((line, i) => positions.set(line, positions.has(line) ? -1 : i))
  return positions
}

function anchors(a, b) {
  const left = unique(a), right = unique(b)
  const pairs = []
  for (let i = 0; i < a.length; i++) {
    if (left.get(a[i]) !== i) continue
    const j = right.get(a[i])
    if (j >= 0) pairs.push([i, j])
  }
  if (!pairs.length) return []
  const tails = []
  const prev = new Int32Array(pairs.length).fill(-1)
  for (let k = 0; k < pairs.length; k++) {
    const j = pairs[k][1]
    let lo = 0, hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (pairs[tails[mid]][1] < j) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[k] = tails[lo - 1]
    tails[lo] = k
  }
  const seq = []
  for (let k = tails.at(-1); k !== -1; k = prev[k]) seq.push(pairs[k])
  return seq.reverse()
}

export function hunks(a, b) {
  const gaps = []
  let start = 0, next = 0
  function gap(end, stop) {
    while (start < end && next < stop && a[start] === b[next]) { start++; next++ }
    while (start < end && next < stop && a[end - 1] === b[stop - 1]) { end--; stop-- }
    if (start !== end || next !== stop) gaps.push({ start, next, end, stop })
  }
  for (const [i, j] of anchors(a, b)) {
    gap(i, j)
    start = i + 1
    next = j + 1
  }
  gap(a.length, b.length)
  return gaps
}

const lines = (text) => text?.match(/[^\n]*\n|[^\n]+$/g) ?? []
const range = (start, length) => `${length ? start + 1 : start},${length}`
const show = (prefix, items) => items.map((line) => prefix + line +
  (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n")).join("")

function diffAgainst(names, baseline, current, limit) {
  const files = []
  let diff = "", truncated = false
  for (const [i, file] of names.entries()) {
    const oldEntry = baseline[i], nowEntry = current[i]
    if (!oldEntry || !nowEntry || oldEntry.kind === "unknown" || nowEntry.kind === "unknown") {
      files.push({ file, unavailable: true })
      continue
    }
    if (oldEntry.kind === "absent" && nowEntry.kind === "absent") continue
    if (oldEntry.kind === "opaque" && nowEntry.kind === "opaque") {
      if (oldEntry.hash === nowEntry.hash) continue
      files.push({ file, unavailable: true })
      continue
    }
    if (oldEntry.kind === "opaque" || nowEntry.kind === "opaque") {
      files.push({
        file, unavailable: true,
        ...(oldEntry.kind === "absent" ? { created: true } : {}),
        ...(nowEntry.kind === "absent" ? { deleted: true } : {}),
      })
      continue
    }
    const old = oldEntry.kind === "absent" ? null : oldEntry.text
    const now = nowEntry.kind === "absent" ? null : nowEntry.text
    if (old === now) continue
    const a = lines(old), b = lines(now)
    const edits = hunks(a, b)
    const stat = {
      file, added: 0, removed: 0,
      ...(old === null ? { created: true } : {}),
      ...(now === null ? { deleted: true } : {}),
      ranges: [],
    }
    files.push(stat)
    const append = (text) => {
      if (limit <= 0) return
      const space = limit - diff.length
      if (text.length > space) truncated = true
      diff += text.slice(0, space)
    }
    if (limit > 0) {
      append(`--- ${old === null ? "/dev/null" : "a/" + file}\n+++ ${now === null ? "/dev/null" : "b/" + file}\n`)
    }
    for (const [j, { start, next, end, stop }] of edits.entries()) {
      stat.added += stop - next
      stat.removed += end - start
      if (stat.ranges.length < 12) {
        const lineStart = next + 1
        const lineEnd = Math.max(lineStart, stop)
        stat.ranges.push(lineStart === lineEnd ? `L${lineStart}` : `L${lineStart}-${lineEnd}`)
      }
      if (limit <= 0) continue
      const pre = Math.min(2, j ? Math.floor((start - edits[j - 1].end) / 2) : start)
      const post = Math.min(2, j + 1 < edits.length ? Math.ceil((edits[j + 1].start - end) / 2) : a.length - end)
      if (diff.length === limit) { truncated = true; continue }
      append(`@@ -${range(start - pre, end - start + pre + post)} +${range(next - pre, stop - next + pre + post)} @@\n`)
      append(show(" ", a.slice(start - pre, start)) + show("-", a.slice(start, end)) +
        show("+", b.slice(next, stop)) + show(" ", a.slice(end, end + post)))
    }
  }
  return { files, diff, truncated }
}

function matchesVerifiedFiles(task, contents) {
  return task.fileHashes && contents.every((entry, i) => {
    const expected = task.fileHashes[task.paths[i]]
    if (entry.kind === "absent") return expected === null
    if (entry.kind === "opaque") return entry.hash === expected
    return entry.kind === "text" && createHash("sha256").update(entry.text).digest("hex") === expected
  })
}

export async function changes(task, limit = 3000) {
  const base = snapshots.get(task.id)
  if (!base?.before) return { unavailable: true }
  const current = task.status === "accepted" ? reviewedContents(task, base) : await snapshot(task)
  if (!current) return { unavailable: true }
  // pair_result can also be requested on a stale workspace. Only retain bytes
  // matching this receipt's hashes, never whatever happens to be on disk later.
  if (task.status === "review" && task.revision && !reviewedContents(task, base) && matchesVerifiedFiles(task, current)) {
    base.latest = { revision: task.revision, contents: current }
  }
  const result = diffAgainst(task.files, base.before, current, limit)
  return {
    files: result.files.map(({ file, added, removed, created, deleted, unavailable }) =>
      unavailable
        ? { file, unavailable, ...(created ? { created } : {}), ...(deleted ? { deleted } : {}) }
        : { file, added, removed, ...(created ? { created } : {}), ...(deleted ? { deleted } : {}) }),
    diff: result.diff,
    truncated: result.truncated,
  }
}

// Tasks are in launch order. Compare each physical path once, from its first
// baseline to its last reviewed version, even when the batch is replayed.
export function combinedChanges(tasks, limit = 4000) {
  const paths = new Map()
  for (const task of tasks) {
    const base = snapshots.get(task.id)
    const current = reviewedContents(task, base)
    for (const [i, path] of task.paths.entries()) {
      if (!paths.has(path)) paths.set(path, { file: task.files[i], before: base?.before?.[i] })
      paths.get(path).after = current?.[i]
    }
  }
  const entries = [...paths.values()]
  return diffAgainst(entries.map((e) => e.file), entries.map((e) => e.before), entries.map((e) => e.after), limit)
}

export async function reviewDelta(task, incremental = false, inlineLimit = 4000) {
  const base = snapshots.get(task.id)
  const baseline = incremental && base?.reviewed ? base.reviewed : base?.before
  const current = await snapshot(task)
  if (!baseline) {
    return { mode: "unavailable", incremental: false, files: task.files, snapshot: current }
  }
  const delta = diffAgainst(task.files, baseline, current, inlineLimit)
  const hasUnavailable = delta.files.some((item) => item.unavailable)
  const largeNewFile = delta.files.some((item) => item.created && item.added > 120)
  if (!delta.truncated && !largeNewFile && !hasUnavailable && delta.diff.length <= inlineLimit) {
    return {
      mode: "inline",
      incremental: !!(incremental && base?.reviewed),
      files: delta.files,
      diff: delta.diff,
      snapshot: current,
    }
  }
  return {
    mode: "stat",
    incremental: !!(incremental && base?.reviewed),
    files: delta.files,
    snapshot: current,
  }
}
