import assert from "node:assert/strict"
import test from "node:test"
import { capShellOutput, outputCache, resultText } from "./shaping.js"

const event = (tool, text, input = {}) => ({
  sessionID: "lead", tool, input,
  result: { content: [{ type: "text", text }], metadata: { exit: 0 } },
})
const idOf = (view) => resultText(view).match(/pair_output\(id="([^"]+)"/)[1]

test("capShellOutput never expands output when diagnostics would exceed original length", () => {
  const mid = Array.from({ length: 10 }, (_, i) => `AssertionError: failure ${i} ${"x".repeat(200)}`).join("\n")
  const text = "H".repeat(1200) + "\n" + mid + "\n" + "T".repeat(2500)
  // text is ~6000 chars, diagnostics ~1500 chars, head+tail+banner+diag ~5300 -> shrinks
  const shrunk = capShellOutput({ content: text })
  assert.ok(shrunk.content.length < text.length)
  // Near 4500 chars with dense error lines, truncation would be longer than original -> untouched
  const tight = "H".repeat(1200) + "\n" + Array.from({ length: 6 }, (_, i) => `Error ${i}: ${"y".repeat(130)}`).join("\n") + "\n" + "T".repeat(2500)
  assert.ok(tight.length > 4500)
  const untouched = capShellOutput({ content: tight })
  assert.equal(untouched.content, tight)
})

test("long logs retain middle failures and the original is pageable only by its session", () => {
  const cache = outputCache()
  const text = "begin\n" + "data\n".repeat(1500) + "AssertionError: expected 42\n" + "more\n".repeat(1500) + "end"
  const input = event("shell", text)
  input.result.metadata.exit = 1
  const view = cache.compact(input)
  assert.match(resultText(view), /Exit code: 1/)
  assert.match(resultText(view), /AssertionError: expected 42/)
  assert.match(resultText(view), /expand with pair_output/)
  assert.doesNotMatch(resultText(view), /narrow your command/)
  assert.match(resultText(view), /end$/)
  assert.equal(view.metadata.exit, 1)
  assert.equal(resultText(input.result), text)
  const id = idOf(view)
  assert.throws(() => cache.expand("different", { id }), /unavailable/)
  assert.throws(() => cache.expand("lead", { id, offset: -1 }), /Invalid/)
  const first = cache.expand("lead", { id })
  const second = cache.expand("lead", { id, offset: Number(first.match(/continue with offset=(\d+)/)[1]) })
  assert.equal(first.slice(first.indexOf("\n") + 1) + second.slice(second.indexOf("\n") + 1), text)
  cache.clear("lead")
  assert.throws(() => cache.expand("lead", { id }), /expired/)
})

test("verbose success previews preserve skips and warnings and never invent a test count", () => {
  const text = "test_abc (tests.Test) ... ok\n".repeat(100) +
    "Warning: check environment\ntest_other ... skipped\nRan 101 tests in 0.1s\nOK (skipped=1)"
  const view = resultText(outputCache().compact(event("shell", text)))
  assert.match(view, /100 passing test lines omitted/)
  assert.match(view, /Warning: check environment/)
  assert.match(view, /Ran 101 tests in 0.1s\nOK \(skipped=1\)/)
  const failed = event("shell", text)
  failed.result.metadata.exit = 1
  assert.equal(outputCache().compact(failed), failed.result)
})

test("broad source previews index returned lines only and preserve targeted reads, docs and mixed media", () => {
  const source = ["class Example:", "    def method(", "        self, arg", "    ) -> str:", ...Array(700).fill("        # Long implementation detail")]
  const text = `Read file example.py, lines 1-${source.length}\n` + source.map((l, i) => `${i + 1}: ${l}`).join("\n")
  const cache = outputCache()
  const input = event("read", text, { path: "example.py" })
  input.result.metadata.truncated = true
  const preview = cache.compact(input)
  assert.match(resultText(preview), /OpenCode also truncated/)
  assert.match(resultText(preview), /L2: Example\.method/)
  assert.ok(resultText(preview).length < 3000)
  for (const options of [{ limit: 900 }, { offset: 1 }, { path: "README.md" }]) {
    const direct = event("read", text, { path: "example.py", ...options })
    assert.equal(cache.compact(direct), direct.result)
  }
  input.result.content.push({ type: "file", uri: "file:///image" })
  assert.equal(cache.compact(input), input.result)
})

test("search previews have bounded storage and small results pass through", () => {
  const cache = outputCache({ entries: 1 })
  const small = event("shell", "done")
  assert.equal(cache.compact(small), small.result)
  const grep = cache.compact(event("grep", "Found 80 matches\n" + "x".repeat(6000)))
  assert.match(resultText(grep), /Found 80 matches/)
  const glob = cache.compact(event("glob", "file.ts\n".repeat(900)))
  assert.throws(() => cache.expand("lead", { id: idOf(grep) }), /expired/)
  assert.match(cache.expand("lead", { id: idOf(glob) }), /file\.ts/)
})
