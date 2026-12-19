import { createHash } from "node:crypto"
import { createReadStream, existsSync } from "node:fs"
import { spawn } from "node:child_process"
import { basename, dirname, join, relative, resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { brief, fileScope, PairError, taskKey } from "./policy.js"

export const isPythonTestFile = (file) => /(?:^|[\\/])(?:test_[^\\/]+|[^\\/]+_test)\.py$/i.test(file)
const normCompare = (value) => {
  const clean = value.replaceAll("\\", "/").replace(/^\.\//, "")
  return process.platform === "win32" ? clean.toLowerCase() : clean
}

export function discoverPythonTests(directory, files, { includePending = false } = {}) {
  const found = new Map()
  const add = (file) => {
    const key = normCompare(directory ? relative(directory, resolve(directory, file)) : file)
    if (!found.has(key)) found.set(key, file)
  }
  for (const file of files) {
    if (!/\.py$/i.test(file)) continue
    if (isPythonTestFile(file)) {
      if (includePending || !directory || existsSync(resolve(directory, file))) add(file)
      continue
    }
    if (!directory) continue
    const dir = dirname(file)
    const stem = basename(file).replace(/\.py$/i, "")
    const candidates = [
      dir === "." ? `test_${stem}.py` : join(dir, `test_${stem}.py`),
      dir === "." ? `${stem}_test.py` : join(dir, `${stem}_test.py`),
      join("tests", `test_${stem}.py`),
      join("tests", `${stem}_test.py`),
    ]
    for (const candidate of candidates) {
      const normalized = candidate.replaceAll("\\", "/")
      if (existsSync(resolve(directory, normalized))) add(normalized)
    }
  }
  return [...found.values()]
}

// Only subtract whole modules run by an equivalent unittest command in this
// verification. Discovery, selectors, filters and other runners stay untouched.
function uncoveredTests(tests, catalog, checks, directory) {
  const base = catalog.get("python-tests")
  const covered = new Set()
  const sameExe = (a, b) => {
    if (normCompare(a) === normCompare(b)) return true
    if (!directory || !/[\\/]/.test(a) || !/[\\/]/.test(b)) return false
    return normCompare(relative(resolve(directory, a), resolve(directory, b))) === ""
  }
  for (const name of checks) {
    if (name === "python-tests") continue
    const cmd = catalog.get(name)
    if (!cmd || cmd.length <= base.length) continue
    if (!sameExe(cmd[0], base[0])) continue
    if (!base.slice(1).every((part, i) => cmd[i + 1] === part)) continue
    const targets = cmd.slice(base.length)
    if (targets.some((arg) => arg.startsWith("-") || arg === "discover")) continue
    for (const arg of targets) {
      if (/\.py$/i.test(arg)) covered.add(normCompare(arg))
      else if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(arg)) covered.add(normCompare(arg.replaceAll(".", "/") + ".py"))
    }
  }
  return tests.filter((name) => !covered.has(normCompare(name)))
}

export function checkVector(name, catalog, files, directory, { includePending = false, checks = [] } = {}) {
  const argv = catalog.get(name)
  if (!argv) return argv
  if (name === "python-syntax") {
    const python = files.filter((file) => /\.py$/i.test(file))
    if (!python.length) throw new PairError("python-syntax requires a writable Python file.")
    return [...argv, ...python]
  }
  if (name === "python-tests") {
    const tests = uncoveredTests(discoverPythonTests(directory, files, { includePending }), catalog, checks, directory)
    if (!tests.length) return null
    return [...argv, ...tests]
  }
  return argv
}

// Hash only static operator-configured check definitions and declared Python
// targets, never live sibling-file discovery on disk (so parallel tasks adding
// or removing test files never trip false "Configured checks changed" errors).
export function staticCheckConfig(catalog, checks = [], files = []) {
  const python = files.filter((file) => /\.py$/i.test(file))
  return digest(checks.map((name) => {
    const argv = catalog.get(name)
    if (!argv) return null
    if (name === "python-syntax") return [...argv, ...python]
    if (name === "python-tests") {
      return [argv, checks.filter((other) => other !== "python-tests").map((other) => catalog.get(other) ?? null)]
    }
    return argv
  }))
}

export const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

// Only operator-configured argument vectors can be executed. Neither a model
// brief nor a file in the task can interpolate arguments into these commands.
export function commands(options = {}) {
  const entries = Object.entries(options.checks ?? {})
  if (entries.length > 32) throw new PairError("Configure at most 32 named checks.")
  if (options.python) {
    if (entries.some(([name]) => name === "python-syntax" || name === "python-tests")) {
      throw new PairError("python-syntax and python-tests are reserved.")
    }
    entries.push(["python-syntax", [options.python, "-I", "-S", "-B", "-c",
      "import pathlib,sys; [compile(p.read_bytes(), str(p), 'exec') for p in map(pathlib.Path,sys.argv[1:])]"]])
    entries.push(["python-tests", [options.python, "-B", "-m", "unittest", "-q"]])
  }
  return new Map(entries.map(([name, argv]) => {
    taskKey(name)
    if ((name === "python-syntax" || name === "python-tests") && !options.python) {
      throw new PairError(`Configure python instead of ${name}.`)
    }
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
  const autoAugment = !checks.length || (checks.length === 1 && checks[0] === "python-syntax")
  if (autoAugment) {
    if (catalog.has("python-syntax") && files.some((file) => /\.py$/i.test(file)) && !selected.includes("python-syntax")) {
      selected.push("python-syntax")
    }
    for (const file of files) {
      const rel = file.replaceAll("\\", "/")
      const base = basename(file)
      const stripped = base.replace(/^test_/, "").replace(/_test(\.py)$/i, "$1")
      const name = checkFor[rel] ?? checkFor[base] ?? checkFor[stripped]
      if (typeof name !== "string" || selected.includes(name)) continue
      if (!catalog.has(name)) throw new PairError(`Unknown configured check: ${name}.`)
      selected.push(name)
    }
    if (catalog.has("python-tests") && !selected.includes("python-tests") &&
        checkVector("python-tests", catalog, files, directory, { includePending: true, checks: selected })) {
      selected.push("python-tests")
    }
    if (selected.length > 8) throw new PairError("Choose up to eight named checks explicitly for this scope.")
  }
  // An explicitly requested unittest run can reuse a shared read-only suite.
  // Default discovery must not start executing arbitrary reference modules.
  const testInputs = checks.includes("python-tests") ? inputs.filter(isPythonTestFile) : []
  const checkConfig = staticCheckConfig(catalog, selected, files)
  const sharedTests = testInputs.length ? { testInputs } : {}
  const fingerprint = digest({ key, paths, readPaths, checks: selected, checkConfig, spec, review, ...sharedTests })
  return { spec, fields: { key, files, paths, inputs, readPaths, checks: selected, checkConfig, request, fingerprint, review, ...sharedTests } }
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

export async function fileDigests(directory, files, expected) {
  const hashes = await hashFiles(directory, files, expected)
  const map = new Map()
  for (let i = 0; i < expected.length; i++) map.set(expected[i], hashes[i])
  return map
}

export async function revisions(task) {
  const fileHashList = await hashFiles(task.directory, task.files, task.paths)
  const inputFiles = task.inputs ?? []
  const inputExpected = task.readPaths ?? []
  const inputHashList = inputFiles.length ? await hashFiles(task.directory, inputFiles, inputExpected) : []
  const expected = [...task.paths, ...inputExpected]
  const fileHashes = Object.fromEntries(task.paths.map((path, i) => [path, fileHashList[i]]))
  const inputHashes = Object.fromEntries(inputExpected.map((path, i) => [path, inputHashList[i]]))
  return {
    combined: digest([expected, [...fileHashList, ...inputHashList]]),
    files: digest([task.paths, fileHashList]),
    inputs: digest([inputExpected, inputHashList]),
    fileHashes,
    inputHashes,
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
  const timeout = AbortSignal.timeout(120_000)
  const signal = AbortSignal.any([tool.signal, timeout])
  return new Promise((done) => {
    let settled = false
    let errorTimer = null
    let error = null
    const stdoutHash = createHash("sha256")
    const stderrHash = createHash("sha256")
    const stdoutDecoder = new StringDecoder("utf8")
    const stderrDecoder = new StringDecoder("utf8")
    let tail = ""
    const maxTail = 2048
    const appendTail = (raw) => {
      const text = stripAnsi(raw)
      if (text) tail = (tail + text).slice(-maxTail)
    }
    const finish = (code, killed) => {
      if (settled) return
      settled = true
      if (errorTimer) clearTimeout(errorTimer)
      appendTail(stdoutDecoder.end())
      appendTail(stderrDecoder.end())
      const problem = timeout.aborted && !tool.signal.aborted
        ? "timeout"
        : signal.aborted ? "stopped" : error || killed
      // Prevent empty unittest runs ("Ran 0 tests ... OK") from falsely passing behavioral checks.
      const zeroTests = name === "python-tests" && (code === 0 || code === 5) && !problem && /\bRan 0 tests?\b/.test(tail)
      const effectiveCode = zeroTests && code === 0 ? 1 : code
      const excerpt = zeroTests
        ? `${tail.trim()}\n[Pair] python-tests executed 0 tests. Check unittest discovery or report a runner mismatch; do not create a replacement script.`
        : effectiveCode !== 0 && tail.trim() ? tail.trim() : undefined
      done({
        name, code: effectiveCode, ms: Date.now() - start,
        ...(problem ? { error: problem } : {}),
        ...(effectiveCode !== 0 ? {
          fingerprint: zeroTests
            ? digest([name, "no-tests"])
            : digest([name, effectiveCode, stdoutHash.digest("hex"), stderrHash.digest("hex")]),
        } : {}),
        ...(excerpt ? { output: excerpt } : {}),
      })
    }

    let child
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: directory, shell: false, windowsHide: true, signal, killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (issue) {
      error = issue.code || "error"
      finish(null, null)
      return
    }

    const attach = (stream, hash, decoder) => {
      let remaining = 4096
      stream.on("data", (chunk) => {
        const part = chunk.subarray(0, remaining)
        if (part.length) hash.update(part)
        remaining -= part.length
        appendTail(decoder.write(chunk))
      })
    }
    attach(child.stdout, stdoutHash, stdoutDecoder)
    attach(child.stderr, stderrHash, stderrDecoder)
    child.on("error", (issue) => {
      error = issue.code || "error"
      // Node's spawn does not guarantee 'close' after an immediate spawn error.
      if (!settled && !errorTimer) {
        errorTimer = setTimeout(() => finish(null, null), 100)
        errorTimer.unref?.()
      }
    })
    child.once("close", (code, killed) => finish(code, killed))
  })
}
