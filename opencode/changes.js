import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { open } from "node:fs/promises"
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
  const before = await snapshot(task)
  if (!snapshots.has(task.id) && snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value)
  snapshots.set(task.id, { before, reviewed: null, spec })
}

export async function captureReview(task) {
  const reviewed = await snapshot(task)
  const existing = snapshots.get(task.id)
  if (existing) {
    existing.reviewed = reviewed
  } else {
    if (snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value)
    snapshots.set(task.id, { before: null, reviewed, spec: task.spec })
  }
}

export const forget = (id) => snapshots.delete(id)
export const originalBrief = (id) => snapshots.get(id)?.spec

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

async function diffAgainst(task, baseline, limit = 3000) {
  if (!baseline) return { unavailable: true }
  const current = await snapshot(task)
  const files = []
  let diff = "", truncated = false
  for (const [i, file] of task.files.entries()) {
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

export async function changes(task, limit = 3000) {
  const base = snapshots.get(task.id)
  if (!base?.before) return { unavailable: true }
  const result = await diffAgainst(task, base.before, limit)
  if (result.unavailable) return result
  return {
    files: result.files.map(({ file, added, removed, created, deleted, unavailable }) =>
      unavailable
        ? { file, unavailable, ...(created ? { created } : {}), ...(deleted ? { deleted } : {}) }
        : { file, added, removed, ...(created ? { created } : {}), ...(deleted ? { deleted } : {}) }),
    diff: result.diff,
    truncated: result.truncated,
  }
}

export async function reviewDelta(task, incremental = false, inlineLimit = 4000) {
  const base = snapshots.get(task.id)
  const baseline = incremental && base?.reviewed ? base.reviewed : base?.before
  const delta = await diffAgainst(task, baseline, inlineLimit)
  if (delta.unavailable) return { mode: "unavailable", incremental: false, files: task.files }
  const largeNewFile = delta.files.some((item) => item.created && item.added > 120)
  if (!delta.truncated && !largeNewFile && delta.diff.length <= inlineLimit) {
    return {
      mode: "inline",
      incremental: !!(incremental && base?.reviewed),
      files: delta.files,
      diff: delta.diff,
    }
  }
  return {
    mode: "stat",
    incremental: !!(incremental && base?.reviewed),
    files: delta.files,
  }
}
