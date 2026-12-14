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

export function contract(input, directory, catalog, checkFor = {}) {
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
  const review = input.review ?? "auto"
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
  const fingerprint = digest({ key, paths, readPaths, checks: selected, checkConfig, spec, ...(review !== "auto" && { review }) })
  return { spec, fields: { key, files, paths, inputs, readPaths, checks: selected, checkConfig, request, fingerprint, review } }
}

// Hash exact working files (including untracked files and absent paths).
// Re-resolve at each boundary so a changed junction cannot redirect a read.
export async function revision(task) {
  const files = [...task.files, ...(task.inputs ?? [])]
  const expected = [...task.paths, ...(task.readPaths ?? [])]
  const hashes = []
  for (const [index, file] of files.entries()) {
    const [path] = fileScope(task.directory, [file])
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
  return digest([expected, hashes])
}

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
    // Keep diagnostics out of storage and prompts; use a bounded digest to
    // stop repeated repairs. The worker can reproduce the command locally.
    const hash = createHash("sha256")
    let remaining = 4096
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        const part = chunk.subarray(0, remaining)
        if (part.length) hash.update(part)
        remaining -= part.length
      })
    }
    child.on("error", (issue) => { error = issue.code || "error" })
    child.once("close", (code, killed) => {
      const problem = signal.aborted ? "stopped" : error || killed
      resolve({
        name, code, ms: Date.now() - start,
        ...(problem ? { error: problem } : {}),
        ...(code !== 0 ? { fingerprint: digest([name, code, hash.digest("hex")]) } : {}),
      })
    })
  })
}
