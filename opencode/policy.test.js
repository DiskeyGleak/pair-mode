import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { editInput, fileKey, fileScope, isThirdPartyPath, leadFiles, modelRef, resolveWorkerRoute, sameRoute, settings, workerPatchFiles } from "./policy.js"
import { appendResultNote, capShellOutput, dedupeReadResult } from "./shaping.js"
import { extractOutline, symbolMap } from "./symbols.js"
import { checkVector, commands, contract, discoverPythonTests, staticCheckConfig } from "./contract.js"

test("OpenCode's implicit default variant does not mask a real route change", () => {
  const model = { providerID: "test", id: "worker", enabled: true, capabilities: { tools: true }, variants: [{ id: "high" }] }
  const implicit = modelRef("test/worker", [model], "Worker")
  assert.ok(sameRoute(implicit, { ...implicit, variant: "default" }))
  assert.ok(!sameRoute(implicit, { ...implicit, variant: "high" }))
  assert.throws(() => modelRef("test/worker#missing", [model], "Worker"), /not available/)
  assert.throws(() => modelRef("other/worker", [model], "Worker"), /not available/)
  assert.equal(settings({ worker: "test/worker#default" }).worker, "test/worker")
  assert.equal(settings({}).defaultReview, "lead")
  assert.equal(settings({}).reviewer, "")
  assert.equal(settings({ reviewer: "test/worker#default", defaultReview: "auto" }).reviewer, "test/worker")
  assert.throws(() => settings({ defaultReview: "invalid" }), /default review/)
  assert.throws(() => settings({ reviewer: "bad route" }), /reviewer/)
})

test("third-party path guard blocks .venv, node_modules, and site-packages for reviewers without blocking grep regexes", () => {
  assert.equal(isThirdPartyPath("/repo", { path: ".venv/Lib/site-packages/uiautomation.py" }, "read"), true)
  assert.equal(isThirdPartyPath("/repo", { pattern: "**/node_modules/**" }, "glob"), true)
  assert.equal(isThirdPartyPath("/repo", { pattern: "**/node_modules/**" }), true)
  assert.equal(isThirdPartyPath("/repo", { pattern: "node_modules", path: "src/policy.js" }, "grep"), false)
  assert.equal(isThirdPartyPath("/repo", { pattern: "foo", include: "**/.venv/**" }, "grep"), true)
  assert.equal(isThirdPartyPath("/repo", { filePath: "/repo/src/app.py" }, "read"), false)
})

test("file claims resolve aliases to one exact path, including new files", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-pair-policy-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, "owned.txt"), "initial", "utf8")
  assert.equal(fileKey(directory, "owned.txt"), fileKey(directory, join(directory, "owned.txt")))
  assert.equal(fileScope(directory, ["src/new.txt"])[0], fileKey(directory, "src/new.txt"))
  assert.throws(() => fileScope(directory, ["owned.txt", "./owned.txt"]), /only once/)
  assert.throws(() => fileScope(directory, ["../other.txt"]), /outside/)
  assert.throws(() => fileScope(directory, ["*.txt"]), /exact/)
  assert.throws(() => fileScope(directory, [join(directory, "owned.txt")]), /relative/)
})

test("ordinary Lead edits and patches extract all explicit target paths while Worker patches stay narrower", () => {
  const edit = { filePath: "file", oldString: "old", newString: "new\n".repeat(80), replaceAll: true }
  assert.deepEqual(leadFiles("edit", edit), ["file"])
  assert.deepEqual(leadFiles("write", { file_path: "other", content: edit.newString }), ["other"])
  assert.equal(editInput({ file_path: "file", old_string: "old", new_string: "" }).file, "file")
  const patch = {
    patchText: "*** Begin Patch\n*** Update File: first.txt\n@@\n-old\n+new\n*** End Patch",
  }
  assert.deepEqual(workerPatchFiles(patch), ["first.txt"])
  const move = { patchText: patch.patchText.replace("@@", "*** Move to: outside.txt\n@@") }
  assert.deepEqual(leadFiles("patch", move), ["first.txt", "outside.txt"])
  assert.deepEqual(workerPatchFiles(move), [])
  const twoFiles = { patchText: patch.patchText.replace("*** End Patch", "*** Add File: second.txt\n+second\n*** End Patch") }
  assert.deepEqual(leadFiles("patch", twoFiles), ["first.txt", "second.txt"])
  assert.deepEqual(workerPatchFiles(twoFiles), ["first.txt", "second.txt"])
})

test("worker route uses configured variant by default and honors explicit effort override including max", () => {
  const fullModel = { providerID: "p", id: "flash", enabled: true, capabilities: { tools: true }, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] }
  const cfg = settings({ worker: "p/flash#max" })
  assert.equal(resolveWorkerRoute(cfg, [fullModel]).variant, "max")
  assert.equal(resolveWorkerRoute(cfg, [fullModel], { effort: "low" }).variant, "low")
  assert.equal(resolveWorkerRoute(cfg, [fullModel], { effort: "high" }).variant, "high")
  assert.equal(resolveWorkerRoute(cfg, [fullModel], { effort: "max" }).variant, "max")
  // Unsupported effort falls back to configured route
  assert.equal(resolveWorkerRoute(cfg, [fullModel], { effort: "medium" }).variant, "max")
})

test("shaping deduplicates unchanged reads, invalidates on file change or compaction, caps shell output, and preserves non-text results", () => {
  const cache = new Map()
  const big = "line\n".repeat(600)
  const first = dedupeReadResult(cache, "s1", { path: "a.py" }, { content: [{ type: "text", text: big }] })
  assert.equal(first.content[0].text, big)
  const second = dedupeReadResult(cache, "s1", { path: "a.py" }, { content: [{ type: "text", text: big }] })
  assert.match(second.content[0].text, /Unchanged since earlier read/)
  // Modified content invalidates immediately
  const modified = dedupeReadResult(cache, "s1", { path: "a.py" }, { content: [{ type: "text", text: big + "# edited\n" }] })
  assert.equal(modified.content[0].text, big + "# edited\n")
  // Compaction reset restores full reads
  cache.delete("s1")
  const afterCompact = dedupeReadResult(cache, "s1", { path: "a.py" }, { content: [{ type: "text", text: big + "# edited\n" }] })
  assert.equal(afterCompact.content[0].text, big + "# edited\n")
  // Non-text content passes through untouched
  const img = { content: [{ type: "file", uri: "file:///a.png", mime: "image/png" }] }
  assert.deepEqual(dedupeReadResult(cache, "s1", { path: "a.png" }, img), img)
  // Shell capping preserves head and tail
  const noisy = "HEAD_MARKER\n" + "x".repeat(6000) + "\nTAIL_TRACEBACK"
  const capped = capShellOutput({ content: noisy })
  assert.match(capped.content, /^HEAD_MARKER/)
  assert.match(capped.content, /Pair truncated/)
  assert.match(capped.content, /TAIL_TRACEBACK$/)
  // Budget note appends cleanly
  const noted = appendResultNote({ content: [{ type: "text", text: "ok" }] }, "[Pair budget]")
  assert.equal(noted.content[0].text, "ok\n[Pair budget]")
})

test("symbolMap extracts signatures with line numbers for large source files", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-pair-symbols-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const largePy = [
    "class Engine:",
    "    def start(self, port: int) -> bool:",
    "        return True",
    ...Array.from({ length: 300 }, (_, i) => `# padding line ${i} ${"x".repeat(25)}`),
    "def helper(name: str):",
    "    return name",
  ].join("\n")
  writeFileSync(join(directory, "engine.py"), largePy, "utf8")
  writeFileSync(join(directory, "tiny.py"), "def small(): pass\n", "utf8")
  const map = await symbolMap(directory, ["engine.py", "tiny.py"])
  assert.match(map, /engine\.py/)
  assert.match(map, /L1: class Engine/)
  assert.match(map, /L2: Engine.start\(self, port: int\) -> bool/)
  assert.match(map, /L304: helper\(name: str\)/)
  assert.doesNotMatch(map, /tiny\.py/)
  assert.match(extractOutline("app.js", "export async function run(x) {}\nclass Store {}\n"), /L1: run\(x\)/)
  const manyHelpers = [
    ...Array.from({ length: 40 }, (_, i) => `def _priv_${i}():\n    return ${i}`),
    "class PublicEngine:",
    "    def run(self):",
    "        return True",
  ].join("\n")
  const prioritized = extractOutline("big.py", manyHelpers)
  assert.match(prioritized, /PublicEngine/)
  assert.match(prioritized, /run\(self\)/)
  assert.match(prioritized, /35\/42 detected/)
  assert.doesNotMatch(prioritized, /_priv_39/)
  assert.match(extractOutline("big.py", manyHelpers, "_PRIV_39"), /L79: _priv_39/)
})

test("Python outlines retain multiline APIs, declaring classes, defaults and return types", () => {
  const source = [
    "class Router:", "    @staticmethod", "    async def resolve(",
    "        key: str,  # user key", "        args = ('):', 2),", "    ) -> str | None:",
    "        return None", "def lookup(", "    key, *, fallback=None", ") -> bool:", "    pass",
  ].join("\n")
  const map = extractOutline("router.py", source)
  assert.match(map, /L3: Router\.resolve\( key: str, args = \('\):', 2\), \) -> str \| None/)
  assert.match(map, /L8: lookup\( key, \*, fallback=None \) -> bool/)
  assert.doesNotMatch(map, /user key/)
})

test("Python outlines preserve methods inside multiline class headers and unindented docstrings", () => {
  const source = [
    "class Widget(",
    "    BaseWidget,",
    "    ScrollMixin,",
    "):",
    '    """Summary line',
    "unindented docstring detail",
    '    """',
    "    def render(self, width: int) -> None:",
    "        pass",
    "    async def refresh(self) -> bool:",
    "        return True",
  ].join("\n")
  const map = extractOutline("widget.py", source)
  assert.match(map, /L1: class Widget\( BaseWidget, ScrollMixin, \)/)
  assert.match(map, /L8: Widget\.render\(self, width: int\) -> None/)
  assert.match(map, /L10: Widget\.refresh\(self\) -> bool/)
})

test("python-tests discovers *_test.py siblings and staticCheckConfig ignores dynamic sibling changes", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-pair-pytests-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, "popup_commands.py"), "x = 1\n", "utf8")
  writeFileSync(join(directory, "test_popup_commands.py"), "import unittest\n", "utf8")
  writeFileSync(join(directory, "extra.py"), "x = 2\n", "utf8")
  writeFileSync(join(directory, "extra_test.py"), "import unittest\n", "utf8")
  assert.deepEqual(discoverPythonTests(directory, ["popup_commands.py"]), ["test_popup_commands.py"])
  assert.deepEqual(discoverPythonTests(directory, ["popup_commands.py", "./test_popup_commands.py"]), ["test_popup_commands.py"])
  assert.deepEqual(discoverPythonTests(directory, ["extra.py"]), ["extra_test.py"])
  // Declared new test file not yet on disk is included when includePending=true
  assert.deepEqual(discoverPythonTests(directory, ["new_mod.py", "test_new_mod.py"], { includePending: true }), ["test_new_mod.py"])

  const catalog = commands({ python: "python" })
  const planned = contract({
    task_key: "cmds", files: ["popup_commands.py"],
    objective: "Update commands", constraints: "Keep API", acceptance: "Tests pass",
    checks: ["python-syntax"],
  }, directory, catalog)
  assert.deepEqual(planned.fields.checks, ["python-syntax", "python-tests"])
  const beforeHash = staticCheckConfig(catalog, planned.fields.checks, planned.fields.files)
  writeFileSync(join(directory, "popup_commands_test.py"), "import unittest\n", "utf8")
  assert.equal(staticCheckConfig(catalog, planned.fields.checks, planned.fields.files), beforeHash)
})

test("deduplicate only whole Python test modules under equivalent commands for this task", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-pair-checks-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const python = join(directory, "bin", "python")
  const base = ["bin/python", "-B", "-m", "unittest", "-q"]
  const catalog = commands({ python, checks: {
    mapped: [...base, "test_parser", "test_cli.py"],
    partial: [...base, "test_parser.Case"],
    filtered: [...base, "-k", "happy", "test_parser"],
    discovery: [...base, "discover"],
    other: ["another/python", ...base.slice(1), "test_parser"],
    flags: ["bin/python", "-m", "unittest", "-q", "test_parser"],
  } })
  const input = { task_key: "parser", spec: "Update parser", files: ["parser.py", "test_parser.py", "test_cli.py"] }
  const plan = contract(input, directory, catalog, { "parser.py": "mapped" })
  assert.deepEqual(plan.fields.checks, ["python-syntax", "mapped"])
  const files = [...input.files, "test_extra.py"]
  const partial = contract({ ...input, files }, directory, catalog, { "parser.py": "mapped" })
  assert.deepEqual(partial.fields.checks, ["python-syntax", "mapped", "python-tests"])
  const vector = (check) => checkVector("python-tests", catalog, files, directory, { includePending: true, checks: [check] })
  assert.deepEqual(vector("mapped"), [python, ...base.slice(1), "test_extra.py"])
  for (const name of ["partial", "filtered", "discovery", "other", "flags"]) assert.ok(vector(name).includes("test_parser.py"))
})
