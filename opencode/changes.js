import { open } from "node:fs/promises"
import { fileScope } from "./policy.js"

// Keep pre-task text out of the durable ledger. Losing the cache must never
// turn an unknown baseline into an empty diff or a passing review.
const snapshots = new Map()
const maxBytes = 512 * 1024

async function snapshot(task) {
  let remaining = maxBytes
  const contents = []
  for (const [index, file] of task.files.entries()) {
    let handle
    try {
      const [path] = fileScope(task.directory, [file])
      if (path !== task.paths[index]) throw new Error("Scope changed")
      handle = await open(path, "r")
      const { size } = await handle.stat()
      if (size > remaining) throw new Error("Too large")
      remaining -= size
      const buffer = Buffer.alloc(size + 1)
      const { bytesRead } = await handle.read(buffer)
      if (bytesRead !== size || buffer.subarray(0, size).includes(0)) throw new Error("Not stable text")
      contents.push(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size)))
    } catch (error) {
      contents.push(error.code === "ENOENT" ? null : undefined)
    } finally { await handle?.close() }
  }
  return contents
}

export async function capture(task, spec) {
  const before = await snapshot(task)
  if (snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value)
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

// Anchor on lines unique on both sides, then trim common edges in each gap.
// Bounded even for generated files containing thousands of repeated lines.
function unique(lines) {
  const positions = new Map()
  lines.forEach((line, i) => positions.set(line, positions.has(line) ? -1 : i))
  return positions
}

function hunks(a, b) {
  const left = unique(a), right = unique(b)
  const gaps = []
  let start = 0, next = 0
  function gap(end, stop) {
    while (start < end && next < stop && a[start] === b[next]) { start++; next++ }
    while (start < end && next < stop && a[end - 1] === b[stop - 1]) { end--; stop-- }
    if (start !== end || next !== stop) gaps.push({ start, next, end, stop })
  }
  for (let i = 0; i < a.length; i++) {
    const j = right.get(a[i])
    if (left.get(a[i]) !== i || !(j >= next)) continue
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
    const old = baseline[i], now = current[i]
    if (old === undefined || now === undefined) {
      files.push({ file, unavailable: true })
      continue
    }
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
      const space = limit - diff.length
      if (text.length > space) truncated = true
      diff += text.slice(0, space)
    }
    append(`--- ${old === null ? "/dev/null" : "a/" + file}\n+++ ${now === null ? "/dev/null" : "b/" + file}\n`)
    for (const [j, { start, next, end, stop }] of edits.entries()) {
      stat.added += stop - next
      stat.removed += end - start
      if (stat.ranges.length < 12) {
        const lineStart = next + 1
        const lineEnd = Math.max(lineStart, stop)
        stat.ranges.push(lineStart === lineEnd ? `L${lineStart}` : `L${lineStart}-${lineEnd}`)
      }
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
    files: result.files.map(({ file, added, removed, unavailable }) =>
      unavailable ? { file, unavailable } : { file, added, removed }),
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
