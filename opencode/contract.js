import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { spawn } from "node:child_process"
import { basename } from "node:path"
import { brief, fileScope, PairError, taskKey } from "./policy.js"

export function checkVector(name, catalog, files) {
  const argv = catalog.get(name)
  if (name !== "python-syntax" || !argv) return argv
  const python = files.filter((file) => /\.py$/i.test(file))
  if (!python.length) throw new PairError("python-syntax requires a writable Python file.")
  return [...argv, ...python]
}

export const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

// Only operator-configured argument vectors can be executed. Neither a model
// brief nor a file in the task can interpolate arguments into these commands.
export function commands(options = {}) {
  const entries = Object.entries(options.checks ?? {})
  if (entries.length > 32) throw new PairError("Configure at most 32 named checks.")
  if (options.python) {
    if (entries.some(([name]) => name === "python-syntax")) throw new PairError("python-syntax is reserved.")
    entries.push(["python-syntax", [options.python, "-I", "-S", "-B", "-c",
      "import pathlib,sys; [compile(p.read_bytes(), str(p), 'exec') for p in map(pathlib.Path,sys.argv[1:])]"]])
  }
  return new Map(entries.map(([name, argv]) => {
    taskKey(name)
    if (name === "python-syntax" && !options.python) throw new PairError("Configure python instead of python-syntax.")
    if (!Array.isArray(argv) || !argv.length || argv.length > 32 ||
      argv.some((arg) => typeof arg !== "string" || !arg || arg.length > 512 || /[\x00-\x1f]/.test(arg))) {
      throw new PairError(`Check ${name} requires an executable and literal arguments.`)
    }
    return [name, argv]
  }))
}

export function contract(input, directory, catalog, checkFor = {}, defaultReview = "lead") {
  const key = taskKey(input.task_key)
  const files = input.files
  const paths = fileScope(directory, files)
  const inputs = input.inputs ?? []
  if (!Array.isArray(inputs)) throw new PairError("Inputs must be exact relative files.")
  const readPaths = inputs.length ? fileScope(directory, inputs) : []
  if (readPaths.some((path) => paths.includes(path))) throw new PairError("Do not repeat writable files in inputs.")
  const checks = input.checks ?? []
  if (!Array.isArray(checks) || checks.length > 8 || new Set(checks).size !== checks.length ||
    checks.some((name) => !catalog.has(name))) {
    throw new PairError(`Choose up to eight distinct configured checks: ${[...catalog.keys()].join(", ") || "none"}.`)
  }
  const spec = input.objective === undefined ? brief(input.spec, "Task brief") : brief([
    `Objective: ${brief(input.objective, "Objective")}`,
    `Constraints: ${brief(input.constraints, "Constraints")}`,
    `Acceptance: ${brief(input.acceptance, "Acceptance")}`,
  ].join("\n"), "Contract")
  const request = input.request_id ?? null
  if (request !== null && (typeof request !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(request))) {
    throw new PairError("Use a request ID of 1–64 letters, digits, underscores or hyphens.")
  }
  const review = input.review ?? defaultReview
  if (!["auto", "independent", "lead"].includes(review)) throw new PairError("Invalid review policy.")
  const selected = [...checks]
  if (!checks.length) {
    if (catalog.has("python-syntax") && files.some((file) => /\.py$/i.test(file))) selected.push("python-syntax")
    for (const file of files) {
      const path = basename(file)
      const name = checkFor[path] ?? checkFor[path.replace(/^test_/, "")]
      if (typeof name !== "string" || selected.includes(name)) continue
      if (!catalog.has(name)) throw new PairError(`Unknown configured check: ${name}.`)
      selected.push(name)
    }
    if (selected.length > 8) throw new PairError("Choose up to eight named checks explicitly for this scope.")
  }
  const checkConfig = digest(selected.map((name) => checkVector(name, catalog, files)))
  const fingerprint = digest({ key, paths, readPaths, checks: selected, checkConfig, spec, review })
  return { spec, fields: { key, files, paths, inputs, readPaths, checks: selected, checkConfig, request, fingerprint, review } }
}

// Hash exact working files (including untracked files and absent paths).
// Re-resolve at each boundary so a changed junction cannot redirect a read.
async function hashFiles(directory, files, expected) {
  const hashes = []
  for (const [index, file] of files.entries()) {
    const [path] = fileScope(directory, [file])
    if (path !== expected[index]) throw new PairError("The task's filesystem scope changed.")
    const hash = createHash("sha256")
    try {
      for await (const chunk of createReadStream(path)) hash.update(chunk)
      hashes.push(hash.digest("hex"))
    } catch (error) {
      if (error.code !== "ENOENT") throw new PairError(`Cannot verify ${file}.`)
      hashes.push(null)
    }
  }
  return hashes
}

export async function revisions(task) {
  const fileHashes = await hashFiles(task.directory, task.files, task.paths)
  const inputFiles = task.inputs ?? []
  const inputExpected = task.readPaths ?? []
  const inputHashes = inputFiles.length ? await hashFiles(task.directory, inputFiles, inputExpected) : []
  const expected = [...task.paths, ...inputExpected]
  return {
    combined: digest([expected, [...fileHashes, ...inputHashes]]),
    files: digest([task.paths, fileHashes]),
    inputs: digest([inputExpected, inputHashes]),
  }
}

export async function revision(task) {
  return (await revisions(task)).combined
}

const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replaceAll("\0", "")

export async function runCheck(ctx, tool, name, argv, directory) {
  const resource = argv.map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(" ")
  await ctx.permission.assert({
    sessionID: tool.sessionID, agent: tool.agent, action: "shell", resources: [resource],
    source: { type: "tool", messageID: tool.messageID, id: tool.id }, save: [],
  })
  tool.signal.throwIfAborted()
  const start = Date.now()
  const signal = AbortSignal.any([tool.signal, AbortSignal.timeout(120_000)])
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: directory, shell: false, windowsHide: true, signal, killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    })
    let error = null
    // Hash head for failure deduplication and keep a bounded sanitized tail
    // in memory so workers see tracebacks without re-running the check.
    const hash = createHash("sha256")
    let remaining = 4096
    let tail = ""
    const maxTail = 2048
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        const part = chunk.subarray(0, remaining)
        if (part.length) hash.update(part)
        remaining -= part.length
        const text = stripAnsi(chunk.toString("utf8"))
        if (text) {
          tail = (tail + text).slice(-maxTail)
        }
      })
    }
    child.on("error", (issue) => { error = issue.code || "error" })
    child.once("close", (code, killed) => {
      const problem = signal.aborted ? "stopped" : error || killed
      const excerpt = code !== 0 && tail.trim() ? tail.trim() : undefined
      resolve({
        name, code, ms: Date.now() - start,
        ...(problem ? { error: problem } : {}),
        ...(code !== 0 ? { fingerprint: digest([name, code, hash.digest("hex")]) } : {}),
        ...(excerpt ? { output: excerpt } : {}),
      })
    })
  })
}
