import { realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path"

export const limits = {
  maxParallel: [1, 8, 3],
  maxAttempts: [1, 64, 8],
  maxFixes: [0, 10, 2],
}
export const reviewLimits = { initial: 16, followup: 8 }
export const scoutLimits = { maxCalls: 14 }
export const workerLimits = { softNudge: 25, warnNudge: 40, hardCap: 55 }
export const reviewVerdictMax = 2500
export const compactThresholdChars = 480_000
export const warmReuseMaxChars = 400_000
export const leadContextWarnChars = 560_000

export const workerAgent = "pair-worker"
export const reviewerAgent = "pair-reviewer"
export const scoutAgent = "pair-scout"
export const reviewerTools = new Set(["read", "glob", "grep", "pair_verdict"])
export const scoutTools = new Set(["read", "glob", "grep"])
export const reviewerInspectTools = new Set(["read", "glob", "grep"])
export const workerTools = new Set(["read", "glob", "grep", "edit", "write", "patch", "shell", "pair_block"])
export const mutations = new Set(["edit", "write", "patch", "apply_patch", "multiedit"])
export const active = (task) => ["starting", "queued", "running"].includes(task.status)

const ignoredReviewDirs = new Set([".venv", "venv", "node_modules", "site-packages", "__pycache__", ".git", ".tox", ".mypy_cache", ".pytest_cache"])

export class PairError extends Error {}

export function settings(input = {}) {
  const mode = input.mode ?? "auto"
  if (!["auto", "economy", "strict"].includes(mode)) throw new PairError("Choose auto, economy or strict delegation.")
  const defaultReview = input.defaultReview ?? "lead"
  if (!["lead", "auto", "independent"].includes(defaultReview)) throw new PairError("Choose lead, auto or independent default review.")
  const adaptiveEffort = input.adaptiveEffort ?? true
  if (typeof adaptiveEffort !== "boolean") throw new PairError("adaptiveEffort must be a boolean.")
  const result = { mode, defaultReview, adaptiveEffort }
  for (const role of ["lead", "worker"]) {
    const route = input[role] ?? (role === "lead" ? "openai/gpt-6.3-astra#high" : "deepseek/deepseek-flash#high")
    const note = input[`${role}Note`] ?? ""
    if (typeof route !== "string" || (route && !/^[^\s/#]+\/[^\s#]+(?:#[^\s/#]+)?$/.test(route))) {
      throw new PairError(`${role}: use provider/model or provider/model#variant.`)
    }
    if (typeof note !== "string" || note.length > 400) {
      throw new PairError(`${role}: instructions must be at most 400 characters.`)
    }
    result[role] = route.endsWith("#default") ? route.slice(0, -8) : route
    result[`${role}Note`] = note.trim()
  }
  const reviewer = input.reviewer ?? ""
  if (typeof reviewer !== "string" || (reviewer && !/^[^\s/#]+\/[^\s#]+(?:#[^\s/#]+)?$/.test(reviewer))) {
    throw new PairError("reviewer: use provider/model, provider/model#variant, or leave blank to follow worker.")
  }
  result.reviewer = reviewer.endsWith("#default") ? reviewer.slice(0, -8) : reviewer
  for (const [name, [min, max, fallback]] of Object.entries(limits)) {
    const value = input[name] ?? fallback
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new PairError(`${name} must be ${min}–${max}.`)
    }
    result[name] = value
  }
  return result
}

export function isThirdPartyPath(directory, input) {
  const candidates = [input?.filePath, input?.file_path, input?.path, input?.pattern]
    .filter((value) => typeof value === "string" && value.trim())
  for (const raw of candidates) {
    const normalized = raw.replaceAll("\\", "/")
    const parts = normalized.split("/")
    if (parts.some((part) => ignoredReviewDirs.has(part.toLowerCase()))) return true
    if (directory && !raw.includes("*") && !raw.includes("?")) {
      try {
        const rel = relative(resolve(directory), resolve(directory, raw)).replaceAll("\\", "/")
        if (rel.split("/").some((part) => ignoredReviewDirs.has(part.toLowerCase()))) return true
      } catch { /* ignore */ }
    }
  }
  return false
}

export function modelRef(route, models, role) {
  const slash = route.indexOf("/")
  if (slash < 1) throw new PairError(`Configure the ${role} route in Pair Mode settings first.`)
  const providerID = route.slice(0, slash)
  const [id, variant] = route.slice(slash + 1).split("#")
  const model = models.find((item) => item.providerID === providerID && item.id === id && item.enabled && item.capabilities.tools)
  if (!model || (variant && !model.variants.some((item) => item.id === variant))) {
    throw new PairError(`${role} route ${route} is not available with tools. Choose an exact model and variant.`)
  }
  return { providerID, id, ...(variant ? { variant } : {}) }
}

export function resolveWorkerRoute(config, models, { effort, quick = false, fix = false } = {}) {
  const base = modelRef(config.worker, models, "Worker")
  const model = models.find((item) => item.providerID === base.providerID && item.id === base.id && item.enabled && item.capabilities.tools)
  const variants = new Set((model?.variants ?? []).map((item) => item.id))
  if (effort && effort !== "auto") {
    if (variants.has(effort)) return { providerID: base.providerID, id: base.id, variant: effort }
    return base
  }
  if (!config.adaptiveEffort || fix) return base
  if (quick) {
    if (variants.has("low")) return { providerID: base.providerID, id: base.id, variant: "low" }
    if (variants.has("medium")) return { providerID: base.providerID, id: base.id, variant: "medium" }
    return base
  }
  if (base.variant && ["high", "max", "xhigh"].includes(base.variant) && variants.has("medium")) {
    return { providerID: base.providerID, id: base.id, variant: "medium" }
  }
  return base
}

export function sameRoute(a, b) {
  return !!a && !!b && a.id === b.id && a.providerID === b.providerID &&
    (a.variant ?? "default") === (b.variant ?? "default")
}

function physical(path) {
  try {
    return realpathSync.native(path)
  } catch (error) {
    const parent = dirname(path)
    if (error.code !== "ENOENT" || parent === path) throw error
    return resolve(physical(parent), basename(path))
  }
}

function inside(root, file) {
  const rel = relative(root, file)
  return rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)
}

export function fileKey(directory, path) {
  if (typeof path !== "string" || !path.trim() || path.length > 520 || /[\x00-\x1f*?<>|]/.test(path)) {
    throw new PairError("Supply an exact workspace file path.")
  }
  if (process.platform === "win32") {
    const tail = path.replace(/^[a-z]:/i, "")
    if (tail.includes(":") || tail.split(/[\\/]/).some((part) => part !== "." && part !== ".." && /[. ]$/.test(part))) {
      throw new PairError("Windows aliases and alternate streams are outside Pair's file scope.")
    }
  }
  const root = resolve(directory)
  const lexical = resolve(root, path)
  const file = physical(lexical)
  if (!inside(root, lexical) || !inside(physical(root), file)) throw new PairError("File is outside the session location.")
  const entry = statSync(file, { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.nlink > 1)) throw new PairError("Expected a regular, non-hardlinked file.")
  return process.platform === "win32" ? file.toLowerCase() : file
}

export function fileScope(directory, files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 24) {
    throw new PairError("Declare between 1 and 24 exact files.")
  }
  const paths = files.map((file) => {
    if (typeof file !== "string" || isAbsolute(file) || (process.platform === "win32" && /^[a-z]:/i.test(file))) {
      throw new PairError("Declare file paths relative to the session location.")
    }
    return fileKey(directory, file)
  })
  if (new Set(paths).size !== paths.length) throw new PairError("Declare each file only once.")
  return paths
}

export function brief(value, name) {
  if (typeof value !== "string" || !value.trim() || value.length > 6500) {
    throw new PairError(`${name} must be 1–6500 characters.`)
  }
  return value.trim()
}

export function taskKey(value) {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(value)) {
    throw new PairError("Use a stable lowercase task key (letters, digits and hyphens).")
  }
  return value
}

export function editInput(input) {
  return {
    file: input?.filePath ?? input?.file_path ?? input?.path,
    before: input?.oldString ?? input?.old_string,
    after: input?.newString ?? input?.new_string,
    replaceAll: input?.replaceAll ?? input?.replace_all,
  }
}

// Only an exact fallback grant needs to match a single replacement. Normal
// Lead patches can span hunks and files; OpenCode applies the patch itself.
export function leadPatchInput(input) {
  const lines = typeof input?.patchText === "string" ? input.patchText.trimEnd().split(/\r?\n/) : undefined
  if (!lines || lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch" ||
    !lines[1]?.startsWith("*** Update File: ") || !/^@@(?: |$)/.test(lines[2] ?? "")) return {}
  const before = []
  const after = []
  let closed = false
  for (const line of lines.slice(3, -1)) {
    if (line === "*** End of File") continue
    if (line.startsWith(" ")) {
      closed ||= before.length > 0
    } else if (!closed && line.startsWith("-") && !after.length) {
      before.push(line.slice(1))
    } else if (!closed && line.startsWith("+") && before.length) {
      after.push(line.slice(1))
    } else return {}
  }
  if (!before.length) return {}
  return { file: lines[1].slice("*** Update File: ".length), before: before.join("\n"), after: after.join("\n") }
}

function patchFiles(input, lead) {
  if (typeof input?.patchText !== "string") return []
  const paths = []
  for (const line of input.patchText.split(/\r?\n/)) {
    if (line.startsWith("*** Update File: ") || line.startsWith("*** Add File: ") ||
      (lead && (line.startsWith("*** Delete File: ") || line.startsWith("*** Move to: ")))) {
      paths.push(line.slice(line.indexOf(": ") + 2))
    } else if (line.startsWith("*** ") && !["*** Begin Patch", "*** End Patch", "*** End of File"].includes(line)) {
      return []
    }
  }
  return paths
}

export const workerPatchFiles = (input) => patchFiles(input, false)

export function leadFiles(tool, input) {
  if (tool === "patch") return patchFiles(input, true)
  if (tool === "edit" || tool === "write") return [editInput(input).file]
  return []
}

export function exactReplacement({ before, after, replaceAll }) {
  return !replaceAll && typeof before === "string" && before.length > 0 && typeof after === "string" && before !== after
}
