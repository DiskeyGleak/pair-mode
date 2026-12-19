import assert from "node:assert/strict"
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { capture, captureReview, changes, forget, hunks, requiresReview, reviewDelta } from "./changes.js"
import { fileScope } from "./policy.js"
import { hasActualChange } from "./ledger.js"

function taskFixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), "opencode-pair-changes-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const task = {
    id: `task_${Math.random().toString(36).slice(2)}`,
    directory,
    files,
    paths: fileScope(directory, files),
    review: "auto",
    checks: [],
  }
  t.after(() => forget(task.id))
  return { directory, task }
}

test("Patience LIS hunks keep moved lines minimal instead of reporting a full-file rewrite", () => {
  const original = Array.from({ length: 60 }, (_, i) => `unique line ${i}\n`)
  const moved = [...original.slice(1), original[0]]
  const edits = hunks(original, moved)
  const removed = edits.reduce((sum, h) => sum + (h.end - h.start), 0)
  const added = edits.reduce((sum, h) => sum + (h.stop - h.next), 0)
  assert.equal(removed, 1)
  assert.equal(added, 1)
})

test("changes preserves created/deleted flags for empty files so hasActualChange detects them", async (t) => {
  const { directory, task } = taskFixture(t, ["__init__.py", "empty.txt"])
  writeFileSync(join(directory, "empty.txt"), "")
  await capture(task, "Create empty __init__.py and delete empty.txt")

  writeFileSync(join(directory, "__init__.py"), "")
  unlinkSync(join(directory, "empty.txt"))
  const delta = await changes(task, 3000)
  assert.equal(delta.files.length, 2)
  assert.deepEqual(delta.files[0], { file: "__init__.py", added: 0, removed: 0, created: true })
  assert.deepEqual(delta.files[1], { file: "empty.txt", added: 0, removed: 0, deleted: true })
  assert.equal(hasActualChange({ changes: delta }), true)
})

test("unchanged binary files are skipped while changed binary files report unavailable", async (t) => {
  const { directory, task } = taskFixture(t, ["asset.bin", "code.js"])
  writeFileSync(join(directory, "asset.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]))
  writeFileSync(join(directory, "code.js"), "export const x = 1\n")
  await capture(task, "Touch code.js only")

  // Unchanged binary + unchanged code -> zero changed files
  const untouched = await changes(task, 3000)
  assert.deepEqual(untouched.files, [])
  assert.equal(hasActualChange({ changes: untouched }), false)
  assert.equal(await requiresReview(task), false)

  // Modify binary file -> reported as unavailable and triggers auto review
  writeFileSync(join(directory, "asset.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]))
  const modified = await changes(task, 3000)
  assert.deepEqual(modified.files, [{ file: "asset.bin", unavailable: true }])
  assert.equal(hasActualChange({ changes: modified }), true)
  assert.equal(await requiresReview(task), true)
})

test("limit=0 suppresses diff text without falsely setting truncated=true", async (t) => {
  const { directory, task } = taskFixture(t, ["mod.js"])
  writeFileSync(join(directory, "mod.js"), "const a = 1\n")
  await capture(task, "Update mod.js")
  writeFileSync(join(directory, "mod.js"), "const a = 2\n")

  const delta = await changes(task, 0)
  assert.equal(delta.diff, "")
  assert.equal(delta.truncated, false)
  assert.deepEqual(delta.files, [{ file: "mod.js", added: 1, removed: 1 }])
})

test("reviewDelta switches cleanly between inline and incremental review baselines", async (t) => {
  const { directory, task } = taskFixture(t, ["mod.js"])
  writeFileSync(join(directory, "mod.js"), "const a = 1\nconst b = 2\n")
  await capture(task, "Update mod.js")
  writeFileSync(join(directory, "mod.js"), "const a = 10\nconst b = 2\n")

  const first = await reviewDelta(task, false, 4000)
  assert.equal(first.mode, "inline")
  assert.equal(first.incremental, false)
  assert.match(first.diff, /-const a = 1\n\+const a = 10/)

  await captureReview(task)
  writeFileSync(join(directory, "mod.js"), "const a = 10\nconst b = 20\n")
  const second = await reviewDelta(task, true, 4000)
  assert.equal(second.mode, "inline")
  assert.equal(second.incremental, true)
  assert.match(second.diff, /-const b = 2\n\+const b = 20/)
  assert.doesNotMatch(second.diff, /const a = 1\n/)
})
