import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { editInput, exactReplacement, fileKey, fileScope, isThirdPartyPath, leadFiles, leadPatchInput, modelRef, sameRoute, settings, workerPatchFiles } from "./policy.js"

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

test("third-party path guard blocks .venv, node_modules, and site-packages for reviewers", () => {
  assert.equal(isThirdPartyPath("/repo", { path: ".venv/Lib/site-packages/uiautomation.py" }), true)
  assert.equal(isThirdPartyPath("/repo", { pattern: "**/node_modules/**" }), true)
  assert.equal(isThirdPartyPath("/repo", { filePath: "/repo/src/app.py" }), false)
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

test("ordinary edits are scoped by path, while a fallback grant requires an exact replacement", () => {
  const edit = { filePath: "file", oldString: "old", newString: "new\n".repeat(80), replaceAll: true }
  assert.deepEqual(leadFiles("edit", edit), ["file"])
  assert.deepEqual(leadFiles("write", { file_path: "other", content: edit.newString }), ["other"])
  assert.equal(exactReplacement(editInput(edit)), false)
  assert.equal(exactReplacement(editInput({ ...edit, replaceAll: false })), true)
  assert.equal(exactReplacement(editInput({ file_path: "file", old_string: "old", new_string: "" })), true)
})

test("Lead claims cover all patch targets; Worker and exact fallback rules remain narrower", () => {
  const patch = {
    patchText: "*** Begin Patch\n*** Update File: first.txt\n@@\n-old\n+new\n*** End Patch",
  }
  assert.deepEqual(workerPatchFiles(patch), ["first.txt"])
  assert.deepEqual(leadPatchInput(patch), { file: "first.txt", before: "old", after: "new" })
  const move = { patchText: patch.patchText.replace("@@", "*** Move to: outside.txt\n@@") }
  assert.deepEqual(leadFiles("patch", move), ["first.txt", "outside.txt"])
  assert.deepEqual(workerPatchFiles(move), [])
  assert.deepEqual(leadPatchInput(move), {})
  const twoFiles = { patchText: patch.patchText.replace("*** End Patch", "*** Add File: second.txt\n+second\n*** End Patch") }
  assert.deepEqual(leadFiles("patch", twoFiles), ["first.txt", "second.txt"])
  assert.deepEqual(workerPatchFiles(twoFiles), ["first.txt", "second.txt"])
  assert.deepEqual(leadPatchInput(twoFiles), {})
})
