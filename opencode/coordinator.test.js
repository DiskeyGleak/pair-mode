import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { claimed, coordinator, getWorkspaceQueues } from "./coordinator.js"
import { forget } from "./changes.js"
import { runCheck } from "./contract.js"
import { getRuntime } from "./ledger.js"
import { contextKeyFor, createLedgerStore, sessionsIndexKeyFor } from "./store.js"
import { fileKey } from "./policy.js"
import { leadPrompt } from "./prompts.js"
import { lastInputUsage } from "./context.js"

const request = {
  request_id: "one", task_key: "example", files: ["answer.txt"], inputs: ["input.txt"],
  objective: "Write the answer", constraints: "Plain text", acceptance: "Contains 42", checks: [],
}
const evidence = "Reviewed answer.txt and compared it with the requested result."
const tool = (sessionID = "sesA") => ({
  sessionID, id: "call", messageID: "msg", agent: "build", signal: new AbortController().signal,
})

async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pair-coordinator-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const write = (value, file = "answer.txt") => writeFileSync(join(directory, file), value)
  const location = { directory }
  const store = new Map()
  const children = new Map()
  const prompts = []
  const synthetics = []
  const permissions = []
  const models = ["lead", "worker", "other"].map((id) => ({
    id, providerID: "p", enabled: true, capabilities: { tools: true }, variants: [],
  }))
  for (const id of ["sesA", "sesB"]) {
    children.set(id, { id, agent: "build", model: { providerID: "p", id: "other" }, location, time: {} })
  }
  let time = 0
  const finish = (id, outcome = "succeeded") => {
    const child = children.get(id)
    child.time.idle = ++time
    child.outcome = outcome
  }
  const ctx = {
    location, options: { lead: "p/lead", worker: "p/worker", ...options },
    storage: {
      get: (key) => structuredClone(store.get(key)),
      set: (key, value) => {
        if (value == null) throw new Error("SQLiteError: NOT NULL constraint failed: kv.value")
        store.set(key, structuredClone(value))
      },
      remove: (key) => { store.delete(key) },
    },
    model: { list: () => models },
    permission: { assert: (input) => permissions.push(input) },
    session: {
      get: ({ sessionID }) => structuredClone(children.get(sessionID)),
      switchModel: ({ sessionID, model }) => { children.get(sessionID).model = model },
      create: (input) => {
        const child = { ...input, location, time: {} }
        children.set(input.id, child)
        return child
      },
      prompt: (input) => {
        prompts.push(input)
        children.get(input.sessionID).time.busy = ++time
        return { id: input.id }
      },
      synthetic: (input) => {
        synthetics.push(input)
        return {}
      },
      wait: ({ sessionID }) => finish(sessionID),
    },
  }
  const pair = coordinator(ctx)
  await Promise.all(["sesA", "sesB"].map((id) => pair.setEnabled(id, true)))
  return { ctx, pair, write, children, finish, permissions, prompts, synthetics, directory }
}

test("queue admission retains claims until execution or cancellation of that exact message", async (t) => {
  const { ctx, pair, directory } = await fixture(t)
  let queued
  ctx.session.prompt = (input) => { queued = input }
  const { id } = await pair.launch(request, tool(), false)
  assert.equal((await pair.status("sesA")).tasks[0].status, "queued")
  await pair.cancelled({ sessionID: id, inboxID: "other" })
  assert.ok(claimed(await pair.state(), fileKey(directory, "answer.txt")))
  await assert.rejects(pair.launch(request, tool("sesB"), false), /overlap/)
  const abort = new AbortController()
  const waiting = pair.wait("sesA", abort.signal)
  abort.abort()
  await assert.rejects(waiting, { name: "AbortError" })
  await pair.cancelled({ sessionID: id, inboxID: queued.id })
  assert.equal((await pair.status("sesA")).tasks[0].status, "interrupted")
  assert.equal(claimed(await pair.state(), fileKey(directory, "answer.txt")), undefined)
})

test("a revived starting worker is joined even behind a large history; status never repeats evidence", async (t) => {
  const { ctx, pair } = await fixture(t)
  const { id } = await pair.launch(request, tool(), false)
  const ledger = await pair.state()
  const tasks = ledger.sesA.tasks
  tasks[0].status = "starting"
  for (let i = 0; i < 50; i++) tasks.push({
    id: `old${i}`, status: "accepted", key: `k${i}`, files: [], paths: [], evidence: "x".repeat(6500),
  })
  ctx.storage.set("sessions-v1", ledger)
  const reloaded = coordinator(ctx)
  const view = await reloaded.status("sesA")
  assert.equal(view.tasks[0].id, id)
  assert.equal(view.tasks[0].status, "running")
  assert.ok(JSON.stringify(view).length < 4000)
  const joined = await reloaded.wait("sesA", tool().signal)
  assert.equal(joined.pending, 0)
  assert.equal(joined.tasks[0].id, id)
  assert.equal((await reloaded.result("sesA", { task_id: id })).status, "review")
})

test("acceptance rejects a second root writing the same file and detects subsequent changes to inputs", async (t) => {
  const { pair, write, finish } = await fixture(t)
  write("42")
  const done = await pair.run(request, tool())
  const input = { task_id: done.id, revision: done.revision, evidence }
  const other = await pair.launch(request, tool("sesB"), false)
  await assert.rejects(pair.accept("sesA", "build", input), /owns/)
  finish(other.id)
  write("changed", "input.txt")
  await assert.rejects(pair.accept("sesA", "build", input), /Stale/)
  assert.equal((await pair.result("sesA", input)).verification, "stale")
  const fresh = await pair.verify(input, tool())
  assert.notEqual(fresh.revision, done.revision)
  assert.equal(fresh.verification, "unverified")
  await assert.rejects(pair.accept("sesA", "build", { ...input, evidence: "x" }), /Describe/)
  const accepted = await pair.accept("sesA", "build", { ...input, revision: fresh.revision })
  assert.equal(accepted.status, "accepted")
  assert.equal(accepted.verification, "unverified")
})

test("a model saved during Pair applies to new tasks without reactivation and cannot move an old conversation", async (t) => {
  const { pair, prompts } = await fixture(t)
  const done = await pair.run(request, tool())
  await pair.save({ ...await pair.prefs(), worker: "p/other" })
  const view = await pair.status("sesA")
  assert.equal(view.worker, "p/other")
  assert.equal(view.settingsChanged, false)
  assert.equal(view.tasks[0].worker, "p/worker")
  await assert.rejects(pair.launch({ task_id: done.id, spec: "fix it" }, tool(), true), /route or instructions changed/)
  assert.equal(prompts.length, 1)
  const next = await pair.run({ ...request, task_key: "second", request_id: "two" }, tool())
  assert.equal(next.worker, "p/other")
})

test("saving max leaves a running high attempt alone; its next review and repair use max", async (t) => {
  const { pair, ctx, children, finish } = await fixture(t)
  ctx.model.list().find((m) => m.id === "worker").variants = [{ id: "high" }, { id: "max" }]
  await pair.save({ ...await pair.prefs(), worker: "p/worker#high" })
  const job = await pair.launch({ ...request, review: "independent" }, tool(), false)
  await pair.save({ ...await pair.prefs(), worker: "p/worker#max" })
  const view = await pair.status("sesA")
  assert.equal(view.worker, "p/worker#max")
  assert.equal(view.tasks[0].worker, "p/worker#high")
  assert.equal(children.get(job.id).model.variant, "high")
  const variants = []
  ctx.session.wait = async ({ sessionID }) => {
    const child = children.get(sessionID)
    variants.push(child.model.variant)
    if (child.agent === "pair-reviewer") {
      await pair.verdict({ ...tool(sessionID), agent: "pair-reviewer" }, {
        state: variants.length === 2 ? "changes" : "pass", report: "Verified output against input.",
      })
    }
    finish(sessionID)
  }
  const [receipt] = (await pair.join({ task_id: job.id }, tool())).tasks
  assert.deepEqual(variants, ["high", "max", "max", "max"])
  assert.equal(receipt.worker, "p/worker#max")
  assert.equal(receipt.fixesLeft, 1)
  assert.equal(receipt.peer, "pass")
})

test("two automatic fixes exhaust the shared repair budget and give actionable feedback", async (t) => {
  const { pair, ctx, children, finish } = await fixture(t)
  let count = 0
  ctx.session.wait = async ({ sessionID }) => {
    if (children.get(sessionID).agent === "pair-reviewer") {
      await pair.verdict({ ...tool(sessionID), agent: "pair-reviewer" },
        { state: "changes", report: `Reproduced defect ${++count}` })
    }
    finish(sessionID)
  }
  const receipt = await pair.run({ ...request, review: "independent" }, tool())
  assert.equal(receipt.attempts, 3)
  assert.equal(receipt.fixesLeft, 0)
  assert.match(receipt.next, /Do not call pair_fix/)
  await assert.rejects(pair.launch({ task_id: receipt.id, spec: "another fix" }, tool(), true), /2\/2 repair rounds/)
  await pair.save({ ...await pair.prefs(), maxFixes: 3 })
  assert.equal((await pair.result("sesA", { task_id: receipt.id })).fixesLeft, 1)
})

test("duplicate requests reserve one child; changes to the contract are rejected", async (t) => {
  const { pair, prompts } = await fixture(t)
  const launches = await Promise.all([pair.launch(request, tool(), false), pair.launch(request, tool(), false)])
  assert.equal(launches[0].id, launches[1].id)
  assert.equal(prompts.length, 1)
  await assert.rejects(pair.launch({ ...request, objective: "Different" }, tool(), false), /different contract/)
  await assert.rejects(pair.launch({ ...request, checks: ["not-configured"] }, tool(), false), /configured checks/)
  const done = await pair.run(request, tool())
  assert.equal(done.attempts, 1)
  assert.equal((await pair.result("sesA", { request_id: request.request_id })).id, done.id)
})

test("pair_run repairs a real failed check on the same child and accepts only its verified revision", async (t) => {
  const { ctx, pair, prompts, permissions, write } = await fixture(t, {
    checks: { answer: [process.execPath, "-e", "process.exit(require('fs').readFileSync('answer.txt','utf8')==='42'?0:1)"] },
  })
  const prompt = ctx.session.prompt
  ctx.session.prompt = (input) => {
    write(prompts.length ? "42" : "41")
    return prompt(input)
  }
  const plan = { ...request, checks: ["answer"] }
  const done = await pair.run(plan, tool())
  assert.equal(done.verification, "verified")
  assert.equal(done.fixes, 1)
  assert.equal(prompts[0].sessionID, prompts[1].sessionID)
  assert.equal(permissions.filter((item) => item.action === "shell").length, 2)
  assert.equal((await pair.run(plan, tool())).revision, done.revision)
  assert.equal(prompts.length, 2)
  const input = { task_id: done.id, revision: done.revision, evidence }
  write("43")
  await assert.rejects(pair.accept("sesA", "build", input), /Stale/)
  write("42")
  assert.equal((await pair.accept("sesA", "build", input)).status, "accepted")
})

test("identical failures stop recovery and cannot be accepted as passing", async (t) => {
  const { pair } = await fixture(t, {
    maxFixes: 6, checks: { failing: [process.execPath, "-e", "console.log('example'); process.exit(1)"] },
  })
  const done = await pair.run({ ...request, checks: ["failing"] }, tool())
  assert.equal(done.fixes, 1)
  assert.equal(done.verification, "failed")
  await assert.rejects(pair.accept("sesA", "build", { task_id: done.id, revision: done.revision, evidence }), /must pass/)
})

test("a denied recheck invalidates the previous green receipt and releases verification claims", async (t) => {
  const { ctx, pair, directory } = await fixture(t, { checks: { ok: [process.execPath, "--version"] } })
  const done = await pair.run({ ...request, checks: ["ok"] }, tool())
  assert.equal(done.verification, "verified")
  const input = { task_id: done.id, revision: done.revision, evidence }
  ctx.permission.assert = () => { throw new Error("denied") }
  await assert.rejects(pair.verify(input, tool()), /denied/)
  assert.equal(claimed(await pair.state(), fileKey(directory, "answer.txt")), undefined)
  await assert.rejects(pair.accept("sesA", "build", input), /Stale/)
})

test("worker blockers prevent automatic retries and cannot be cleared by accepting", async (t) => {
  const { ctx, pair, permissions } = await fixture(t, { checks: { ok: [process.execPath, "--version"] } })
  const prompt = ctx.session.prompt
  ctx.session.prompt = async (input) => {
    const admission = prompt(input)
    await pair.block({ ...tool(input.sessionID), agent: "pair-worker" }, "decision")
    return admission
  }
  const done = await pair.run({ ...request, checks: ["ok"] }, tool())
  assert.equal(done.blocker, "decision")
  assert.equal(done.fixes, 0)
  assert.ok(!permissions.some((item) => item.action === "shell"))
  await assert.rejects(pair.accept("sesA", "build", { task_id: done.id, revision: done.revision, evidence }), /blocker/)
})

test("review policy is pinned until reactivation and Plan cannot start work", async (t) => {
  const { pair, prompts } = await fixture(t)
  await pair.save({ ...await pair.prefs(), defaultReview: "independent" })
  const current = await pair.status("sesA")
  assert.equal(current.defaultReview, "lead")
  assert.equal(current.settingsChanged, true)
  await pair.setEnabled("sesA", false)
  assert.equal((await pair.setEnabled("sesA", true)).defaultReview, "independent")
  await assert.rejects(pair.run(request, { ...tool(), agent: "plan" }), /Plan/)
  assert.equal(prompts.length, 0)
})

test("a blocked session read cannot hold up an unrelated root", { timeout: 3000 }, async (t) => {
  const { ctx, pair, finish } = await fixture(t)
  const a = await pair.launch(request, tool(), false)
  const b = await pair.launch({ ...request, files: ["b.txt"] }, tool("sesB"), false)
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const get = ctx.session.get
  ctx.session.get = async (input) => {
    if (input.sessionID === a.id) {
      entered.resolve()
      await gate.promise
    }
    return get(input)
  }
  const pending = pair.status("sesA")
  await entered.promise
  finish(b.id)
  assert.equal((await pair.status("sesB")).tasks[0].status, "review")
  gate.resolve()
  await pending
})

test("targeted wait checks and accepts one job while another reads a common dependency", async (t) => {
  const { pair, write, finish } = await fixture(t, { checks: { ok: [process.execPath, "--version"] } })
  write("before\nkeep\nend\n")
  const a = await pair.launch({ ...request, checks: ["ok"] }, tool(), false)
  const b = await pair.launch({ ...request, request_id: "two", task_key: "two", files: ["second.txt"] }, tool(), false)
  write("after\nkeep\nend\n")
  finish(a.id)
  const joined = await pair.join({ task_id: a.id }, tool())
  assert.equal(joined.pending, 1)
  assert.equal(joined.slots, 2)
  assert.equal(joined.tasks.length, 1)
  const [receipt] = joined.tasks
  assert.equal(receipt.verification, "verified")
  assert.match(receipt.changes.diff, /-before\n\+after\n keep/)
  assert.deepEqual(receipt.changes.files, [{ file: "answer.txt", added: 1, removed: 1 }])
  await pair.accept("sesA", "build", { task_id: a.id, revision: receipt.revision, evidence })
  assert.deepEqual((await pair.compact("sesA")).tasks.map((task) => task.id), [b.id])
  assert.deepEqual((await pair.join({}, tool())).tasks.map((task) => task.id), [b.id])
  assert.deepEqual((await pair.join({}, tool())).tasks, [])
})

test("a stateful read-only reviewer requests a repair, then reuses its session with an incremental delta", async (t) => {
  const { pair, ctx, children, write, prompts, finish, directory } = await fixture(t, { maxParallel: 1 })
  const reviewers = []
  ctx.session.wait = async ({ sessionID }) => {
    const child = children.get(sessionID)
    if (child.agent === "pair-reviewer") {
      reviewers.push(sessionID)
      const state = await pair.state()
      const task = state.sesA.tasks.find((item) => item.id === sessionID)
      assert.deepEqual(task.paths, [])
      assert.equal(claimed(state, fileKey(directory, "answer.txt")).id, sessionID)
      if (reviewers.length === 1) {
        assert.match(prompts.at(-1).text, /Contains 42/)
      } else {
        assert.match(prompts.at(-1).text, /Follow-up review \(round 2\)/)
        assert.match(prompts.at(-1).text, /Incremental diff since last review/)
        assert.match(prompts.at(-1).text, /-41\n\+42/)
      }
      assert.equal((await pair.compact("sesA")).slots, 0)
      const reviewer = { ...tool(sessionID), agent: "pair-reviewer" }
      await pair.verdict(reviewer, reviewers.length === 1 ?
        { state: "changes", report: "answer.txt contains 41 instead of 42." } :
        { state: "pass", report: "Compared the final output to the requested answer." })
      await assert.rejects(pair.verdict(reviewer, { state: "pass", report: "again" }), /outstanding/)
    } else write(reviewers.length ? "42\n" : "41\n")
    finish(sessionID)
  }
  const done = await pair.run({ ...request, review: "independent" }, tool())
  assert.equal(done.peer, "pass")
  assert.equal(done.fixes, 1)
  // Same reviewer session reused across both rounds for KV-cache efficiency
  assert.equal(new Set(reviewers).size, 1)
  assert.equal(prompts[0].sessionID, prompts[2].sessionID)
  assert.match(prompts[2].text, /41 instead of 42/)
  // Passed peer review omits redundant diff text in compact receipt; detail restores full diff
  assert.equal(done.changes.diff, "")
  const detailed = await pair.result("sesA", { task_id: done.id, detail: true }, tool())
  assert.match(detailed.changes.diff, /\+42/)
  assert.doesNotMatch(detailed.changes.diff, /41/)
  const status = await pair.status("sesA")
  assert.equal(status.total, 1)
  assert.equal(status.usage.workers.workers, 2)
  assert.equal(status.stats.reviews, 2)
  assert.equal(status.stats.changesRequested, 1)
  // Output change invalidates peer review
  write("modified after peer review")
  const stale = await pair.verify({ task_id: done.id }, tool())
  await assert.rejects(pair.accept("sesA", "build", { task_id: done.id, revision: stale.revision, evidence }), /Independent/)
})

test("default review is lead; auto review skips small diffs and triggers on large code changes", async (t) => {
  const { pair, ctx, write, finish, children } = await fixture(t)
  let linesToWrite = 300
  let targetFile = "answer.js"
  ctx.session.wait = ({ sessionID }) => {
    if (children.get(sessionID).agent === "pair-worker") write("line of changed code\n".repeat(linesToWrite), targetFile)
    finish(sessionID)
  }
  // Default review="lead" does not spawn an independent reviewer even on 300 lines
  const leadOnly = await pair.run({ ...request, request_id: "lead-default", task_key: "lead-default", files: ["answer.js"] }, tool())
  assert.equal(leadOnly.peer, undefined)
  assert.equal(leadOnly.changes.truncated, true)
  assert.equal(leadOnly.changes.diff.length, 6000)

  // review="auto" skips a small 20-line code change
  linesToWrite = 20
  targetFile = "small.js"
  const smallAuto = await pair.run({ ...request, request_id: "auto-small", task_key: "auto-small", files: ["small.js"], review: "auto" }, tool())
  assert.equal(smallAuto.peer, undefined)

  // Explicit review="auto" on 300 new lines requires a real verdict; a silent reviewer is not a pass
  linesToWrite = 300
  targetFile = "large.js"
  const done = await pair.run({ ...request, request_id: "auto-large", task_key: "auto-large", files: ["large.js"], review: "auto" }, tool())
  assert.equal(done.peer, "incomplete")
  assert.equal(done.changes.truncated, true)
  assert.equal(done.changes.files[0].added, 300)
  assert.equal(done.changes.diff.length, 6000)
  assert.equal((await pair.result("sesA", { task_id: done.id, detail: true }, tool())).changes.truncated, false)
  await assert.rejects(pair.accept("sesA", "build", { task_id: done.id, revision: done.revision, evidence }), /Independent/)
})

test("input-only change re-runs checks without wiping a passing peer verdict on unchanged outputs", async (t) => {
  const { pair, ctx, children, write, finish } = await fixture(t, { checks: { ok: [process.execPath, "--version"] } })
  let reviewCount = 0
  ctx.session.wait = async ({ sessionID }) => {
    const child = children.get(sessionID)
    if (child.agent === "pair-reviewer") {
      reviewCount++
      await pair.verdict({ ...tool(sessionID), agent: "pair-reviewer" }, { state: "pass", report: "Verified output." })
    } else write("42\n")
    finish(sessionID)
  }
  const done = await pair.run({ ...request, checks: ["ok"], review: "independent" }, tool())
  assert.equal(done.peer, "pass")
  assert.equal(reviewCount, 1)
  // Change only the input dependency; output file answer.txt is untouched
  write("updated input", "input.txt")
  const reverified = await pair.finish({ task_id: done.id }, tool(), true)
  assert.equal(reverified.verification, "verified")
  assert.equal(reverified.peer, "pass")
  assert.equal(reviewCount, 1)
  const accepted = await pair.accept("sesA", "build", { task_id: done.id, revision: reverified.revision, evidence })
  assert.equal(accepted.status, "accepted")
})

test("failed check passes bounded output tail to worker and pair_accept(verify=true) handles direct Lead tweaks in one call", async (t) => {
  const { ctx, pair, prompts, write } = await fixture(t, {
    checks: { answer: [process.execPath, "-e", "const v=require('fs').readFileSync('answer.txt','utf8'); if(v!=='42'){console.error('EXPECTED_42_GOT_'+v); process.exit(1)}"] },
  })
  const prompt = ctx.session.prompt
  ctx.session.prompt = (input) => {
    write(prompts.length ? "42" : "41")
    return prompt(input)
  }
  const done = await pair.run({ ...request, checks: ["answer"] }, tool())
  assert.equal(done.verification, "verified")
  assert.equal(done.fixes, 1)
  assert.match(prompts[1].text, /EXPECTED_42_GOT_41/)

  // Lead makes a small direct tweak and accepts in one verify=true step
  write("42")
  write("changed input", "input.txt")
  const accepted = await pair.accept("sesA", "build", { task_id: done.id, verify: true, evidence }, false, tool())
  assert.equal(accepted.status, "accepted")
  assert.equal(accepted.verification, "verified")
})

test("manual Lead pair_fix after a passing peer review defaults to Lead review; separate reviewer route is honored", async (t) => {
  const { pair, ctx, children, write, finish } = await fixture(t)
  await pair.save({ ...await pair.prefs(), reviewer: "p/other" })
  const reviewerModels = []
  ctx.session.wait = async ({ sessionID }) => {
    const child = children.get(sessionID)
    if (child.agent === "pair-reviewer") {
      reviewerModels.push(child.model.id)
      await pair.verdict({ ...tool(sessionID), agent: "pair-reviewer" }, { state: "pass", report: "Looks good." })
    } else write("42\n")
    finish(sessionID)
  }
  const done = await pair.run({ ...request, review: "independent" }, tool())
  assert.deepEqual(reviewerModels, ["other"])
  assert.equal(done.peer, "pass")
  // Manual Lead fix after pass does not force another cold independent review
  await pair.launch({ task_id: done.id, spec: "Tiny wording tweak." }, tool(), true)
  const [fixed] = (await pair.join({ task_id: done.id }, tool())).tasks
  assert.deepEqual(reviewerModels, ["other"])
  assert.equal(fixed.peer, undefined)
  const accepted = await pair.accept("sesA", "build", { task_id: fixed.id, revision: fixed.revision, evidence })
  assert.equal(accepted.status, "accepted")
})

test("leadPrompt stays static across turns for KV-cache stability", () => {
  const a = leadPrompt("note", ["unit"], "auto", "lead")
  const b = leadPrompt("note", ["unit"], "auto", "lead")
  assert.equal(a, b)
  assert.match(a, /Join outstanding workers before finishing/)
})

test("configured Python syntax check uses literal scoped filenames, even on the async path", async (t) => {
  const { pair, ctx, write, finish, permissions } = await fixture(t, { python: "python", maxFixes: 0 })
  const file = "file with space.py"
  ctx.session.wait = ({ sessionID }) => { write("if broken:\n", file); finish(sessionID) }
  await pair.launch({ ...request, files: [file] }, tool(), false)
  const [done] = (await pair.join({}, tool())).tasks
  assert.equal(done.verification, "failed")
  assert.equal(done.results[0].name, "python-syntax")
  assert.equal(done.results[0].code, 1)
  assert.ok(permissions.find((p) => p.action === "shell").resources[0].includes(file))
  write("answer = 42\n", file)
  const corrected = await pair.finish({ task_id: done.id }, tool(), true)
  assert.equal(corrected.verification, "verified")
})

test("quick acceptance requires the project's exact check, an existing small diff and Lead opt-in", async (t) => {
  const { ctx, directory, write, finish } = await fixture(t)
  write("41\n")
  const project = {
    checks: { answer: [process.execPath, "-e", "process.exit(require('fs').readFileSync('answer.txt','utf8').trim()==='42'?0:1)"] },
    checkFor: { "answer.txt": "answer" }, quickAccept: { "answer.txt": "answer" },
  }
  ctx.options.projects = { [directory]: project }
  const pair = coordinator(ctx)
  const input = { file: "answer.txt", task_key: "small", spec: "Set answer to 42" }
  ctx.session.wait = ({ sessionID }) => { write("42\n"); finish(sessionID) }
  const manual = await pair.quick(input, tool())
  assert.equal(manual.status, "review")
  assert.equal(manual.verification, "verified")
  write("41\n")
  const approved = await pair.quick({ ...input, auto_accept: true }, tool())
  assert.equal(approved.status, "accepted")
  assert.equal(approved.automatic, true)
  write("old\n".repeat(12))
  const larger = await pair.quick({ ...input, auto_accept: true }, tool())
  assert.equal(larger.status, "review")
})

test("worker keeps configured max variant by default and honors explicit per-task effort", async (t) => {
  const { pair, ctx, children, write, finish } = await fixture(t, {
    checks: { ok: [process.execPath, "-e", "process.exit(require('fs').readFileSync('answer.txt','utf8')==='42'?0:1)"] },
  })
  ctx.model.list().find((m) => m.id === "worker").variants = [{ id: "low" }, { id: "high" }, { id: "max" }]
  await pair.save({ ...await pair.prefs(), worker: "p/worker#max" })
  const seenVariants = []
  let runs = 0
  ctx.session.wait = ({ sessionID }) => {
    seenVariants.push(children.get(sessionID).model.variant)
    write(++runs === 1 ? "41" : "42")
    finish(sessionID)
  }
  const done = await pair.run({ ...request, checks: ["ok"] }, tool())
  assert.equal(done.fixes, 1)
  assert.deepEqual(seenVariants, ["max", "max"])
  const lowSeen = []
  ctx.session.wait = ({ sessionID }) => { lowSeen.push(children.get(sessionID).model.variant); write("42"); finish(sessionID) }
  await pair.quick({ file: "answer.txt", task_key: "tiny", spec: "Quick edit", effort: "low" }, tool())
  assert.deepEqual(lowSeen, ["low"])
  await pair.save({ ...await pair.prefs(), worker: "p/worker#high" })
  await pair.quick({ file: "answer.txt", task_key: "explicit-max", spec: "Check answer", effort: "max" }, tool())
  assert.deepEqual(lowSeen, ["low", "max"])
})

test("auto-compacts bloated worker context before repair and refreshes previousIdle", async (t) => {
  const { pair, ctx, children, write, prompts } = await fixture(t)
  let compacted = 0
  ctx.session.context = () => [{ type: "assistant", content: [], tokens: { input: 100, cache: { read: 120_000 } } }]
  ctx.session.compact = ({ sessionID }) => {
    compacted++
    children.get(sessionID).time.busy = 900
  }
  const origWait = ctx.session.wait
  ctx.session.wait = ({ sessionID }) => origWait({ sessionID })
  write("41")
  const done = await pair.run(request, tool())
  assert.equal(compacted, 0)
  await pair.launch({ task_id: done.id, spec: "Fix to 42" }, tool(), true)
  assert.equal(compacted, 1)
  assert.match(prompts.at(-1).text, /Acceptance: Contains 42/)
  assert.match(prompts.at(-1).text, /Exact writable files: \["answer.txt"\]/)
  assert.match(prompts.at(-1).text, /Fix to 42/)
  write("42")
  const [fixed] = (await pair.join({ task_id: done.id }, tool())).tasks
  assert.equal(fixed.status, "review")
  assert.equal(fixed.fixes, 1)
})

test("warm worker continuation reuses lean session without double-counting usage, and falls back when bloated", async (t) => {
  const { pair, ctx, children, prompts, write, finish } = await fixture(t)
  let activeTokens = 50_000
  ctx.session.context = () => [{ type: "assistant", content: [], tokens: { input: activeTokens } }]
  ctx.session.wait = ({ sessionID }) => {
    const child = children.get(sessionID)
    child.cost = (child.cost ?? 0) + 0.05
    child.tokens = { input: 1000, output: 200, reasoning: 100, cache: { read: 500, write: 0 } }
    write("42")
    finish(sessionID)
  }
  const first = await pair.run(request, tool())
  await pair.accept("sesA", "build", { task_id: first.id, revision: first.revision, evidence })
  // Lean session: Task 2 continues on the exact same OpenCode child session
  const second = await pair.run({ ...request, request_id: "two", task_key: "second", continue_from: first.id }, tool())
  assert.equal(second.continuedFrom, first.id)
  assert.equal(prompts[1].sessionID, prompts[0].sessionID)
  assert.match(prompts[1].text, /replaces the previous assignment and write scope/)
  // Usage deduplicates by underlying OpenCode session (1 unique session, not 2)
  const view = await pair.status("sesA")
  assert.equal(view.total, 2)
  assert.equal(view.usage.workers.workers, 1)
  assert.equal(view.usage.workers.cost, 0.1)
  await pair.accept("sesA", "build", { task_id: second.id, revision: second.revision, evidence })

  // Bloated session: cleanly falls back to a fresh session
  activeTokens = 105_000
  const third = await pair.run({ ...request, request_id: "three", task_key: "third", continue_from: second.id }, tool())
  assert.equal(third.continuedFrom, undefined)
  assert.notEqual(prompts[2].sessionID, prompts[0].sessionID)
})

test("pair_verify(review='independent') escalates a Lead-reviewed task on demand without rerunning green checks", async (t) => {
  const { pair, ctx, children, write, finish, permissions } = await fixture(t, { checks: { ok: [process.execPath, "--version"] } })
  let reviewed = 0
  ctx.session.wait = async ({ sessionID }) => {
    const child = children.get(sessionID)
    if (child.agent === "pair-reviewer") {
      reviewed++
      await pair.verdict({ ...tool(sessionID), agent: "pair-reviewer" }, { state: "pass", report: "Escalated review passed." })
    } else write("42")
    finish(sessionID)
  }
  const done = await pair.run({ ...request, checks: ["ok"] }, tool())
  assert.equal(done.peer, undefined)
  assert.equal(done.verification, "verified")
  const shellBefore = permissions.filter((p) => p.action === "shell").length
  const escalated = await pair.finish({ task_id: done.id, review: "independent" }, tool(), true)
  assert.equal(reviewed, 1)
  assert.equal(escalated.peer, "pass")
  assert.equal(permissions.filter((p) => p.action === "shell").length, shellBefore)
})

test("pair_wait(any=true) wakes as soon as the first parallel worker finishes", async (t) => {
  const { pair, ctx, finish } = await fixture(t)
  const slowGate = Promise.withResolvers()
  const a = await pair.launch({ ...request, request_id: "pa", task_key: "pa", files: ["a.txt"], inputs: [] }, tool(), false)
  const b = await pair.launch({ ...request, request_id: "pb", task_key: "pb", files: ["b.txt"], inputs: [] }, tool(), false)
  ctx.session.wait = async ({ sessionID }, opts) => {
    if (sessionID === a.id) {
      await new Promise((resolve) => {
        opts?.signal?.addEventListener("abort", resolve, { once: true })
        slowGate.promise.then(resolve)
      })
      return
    }
    finish(sessionID)
  }
  const first = await pair.join({ any: true }, tool())
  assert.equal(first.tasks.length, 1)
  assert.equal(first.tasks[0].id, b.id)
  assert.equal(first.pending, 1)
  finish(a.id)
  slowGate.resolve()
  const rest = await pair.join({}, tool())
  assert.equal(rest.tasks.length, 1)
  assert.equal(rest.tasks[0].id, a.id)
})

test("large input file injects a compact symbol map into the initial worker brief", async (t) => {
  const { pair, prompts, write } = await fixture(t)
  const bigPy = ["class Router:", "    def route(self, goal):", "        return goal", ...Array.from({ length: 300 }, (_, i) => `# line ${i} ${"x".repeat(25)}`)].join("\n")
  write(bigPy, "router.py")
  await pair.run({ ...request, files: ["out.py"], inputs: ["router.py"] }, tool())
  assert.match(prompts[0].text, /Reference symbol map/)
  assert.match(prompts[0].text, /L1: class Router/)
  assert.match(prompts[0].text, /L2: Router.route\(self, goal\)/)
})

test("pair_batch executes a dependency DAG in one call, serializes overlapping files, chains warm workers, and auto-accepts", async (t) => {
  const { pair, ctx, prompts, write, finish } = await fixture(t, {
    maxParallel: 2,
    checks: { ok: [process.execPath, "--version"] },
  })
  const order = []
  ctx.session.context = () => [{ type: "assistant", content: [], tokens: { input: 1000 } }]
  ctx.session.wait = ({ sessionID }) => {
    const lastPrompt = prompts.findLast((p) => p.sessionID === sessionID)
    const name = lastPrompt.text.match(/task ([a-z0-9-]+)|contract "([a-z0-9-]+)"/)?.[1] ?? lastPrompt.text.match(/contract "([a-z0-9-]+)"/)?.[1]
    order.push(name)
    if (name === "first") write("ok\n", "a.txt")
    else if (name === "independent") write("ok\n", "b.txt")
    else if (name === "followup") write("ok v2\n", "a.txt")
    finish(sessionID)
  }
  const out = await pair.batch({
    batch_id: "m1",
    tasks: [
      { task_key: "first", files: ["a.txt"], objective: "Create a", constraints: "None", acceptance: "a exists", checks: ["ok"] },
      { task_key: "independent", files: ["b.txt"], objective: "Create b", constraints: "None", acceptance: "b exists", checks: ["ok"] },
      { task_key: "followup", after: ["first"], files: ["a.txt"], objective: "Refine a", constraints: "None", acceptance: "a updated", checks: ["ok"] },
    ],
  }, tool())
  assert.equal(out.totals.total, 3)
  assert.equal(out.totals.accepted, 3)
  assert.equal(out.totals.needsAttention, 0)
  assert.equal(out.totals.skipped, 0)
  assert.equal(out.accepted.length, 3)
  // Followup ran AFTER first and chained onto first's warm worker session
  const followupRow = out.accepted.find((r) => r.key === "followup")
  const firstRow = out.accepted.find((r) => r.key === "first")
  assert.equal(followupRow.continuedFrom, firstRow.id)
  assert.ok(order.indexOf("first") < order.indexOf("followup"))
  // All 3 tasks are accepted in ledger
  const view = await pair.status("sesA")
  assert.equal(view.stats.accepted, 3)
})

test("pair_batch rejects dependency cycles and skips downstream dependents when an upstream task fails", async (t) => {
  const { pair } = await fixture(t, {
    maxFixes: 0,
    checks: { fail: [process.execPath, "-e", "console.error('BOOM'); process.exit(1)"], ok: [process.execPath, "--version"] },
  })
  await assert.rejects(pair.batch({
    tasks: [
      { task_key: "a", after: ["b"], files: ["a.txt"], objective: "A", constraints: "C", acceptance: "OK" },
      { task_key: "b", after: ["a"], files: ["b.txt"], objective: "B", constraints: "C", acceptance: "OK" },
    ],
  }, tool()), /cycle/)

  const out = await pair.batch({
    tasks: [
      { task_key: "broken", files: ["a.txt"], objective: "Fail", constraints: "C", acceptance: "OK", checks: ["fail"] },
      { task_key: "downstream", after: ["broken"], files: ["c.txt"], objective: "Depends on broken", constraints: "C", acceptance: "OK", checks: ["ok"] },
      { task_key: "unrelated", files: ["b.txt"], objective: "Succeeds", constraints: "C", acceptance: "OK", checks: ["ok"] },
    ],
  }, tool())
  assert.equal(out.totals.accepted, 0)
  assert.equal(out.totals.needsAttention, 2)
  assert.equal(out.totals.skipped, 1)
  assert.equal(out.needsAttention.find((t) => t.key === "unrelated").status, "review")
  assert.match(out.needsAttention.find((t) => t.key === "unrelated").next, /no file changes/)
  const broken = out.needsAttention.find((t) => t.key === "broken")
  assert.match(broken.failureOutput, /BOOM/)
  assert.equal(broken.fixesLeft, 0)
  assert.match(broken.next, /Do not call pair_fix/)
  assert.equal(broken.next, (await pair.result("sesA", { task_id: broken.id })).next)
  assert.equal(out.skipped[0].key, "downstream")
  assert.match(out.skipped[0].reason, /broken/)
})

test("batch pair_accept surfaces contextHint at 230K measured tokens and maybeCompactLead auto-compacts when idle", async (t) => {
  const { pair, ctx, write } = await fixture(t)
  write("1", "a.txt")
  write("2", "b.txt")
  const a = await pair.run({ ...request, request_id: "ba", task_key: "ba", files: ["a.txt"], inputs: [] }, tool())
  const b = await pair.run({ ...request, request_id: "bb", task_key: "bb", files: ["b.txt"], inputs: [] }, tool())
  let compacted = 0
  ctx.session.compact = () => { compacted++ }
  ctx.session.context = ({ sessionID }) => sessionID === "sesA"
    ? { window: { measured: 235_000 } }
    : { window: { measured: 10_000 } }
  const res = await pair.accept("sesA", "build", {
    evidence: "Reviewed both a.txt and b.txt outputs.",
    tasks: [
      { task_id: a.id, revision: a.revision },
      { task_id: b.id, revision: b.revision },
    ],
  }, false, tool())
  assert.equal(res.accepted.length, 2)
  assert.equal(res.accepted[0].status, "accepted")
  assert.equal(res.accepted[1].status, "accepted")
  assert.match(res.contextHint, /~235K tokens/)
  assert.equal(await pair.maybeCompactLead("sesA"), true)
  assert.equal(compacted, 1)
})

test("native active messages use only the last successful input in the current epoch", () => {
  const messages = [
    { type: "assistant", tokens: { input: 900000 } },
    { type: "assistant", id: "last", tokens: { input: 100, cache: { read: 229890, write: 10 }, output: 10000 } },
    { type: "assistant", finish: "error", tokens: { input: 900000 } },
    { type: "synthetic", text: "x".repeat(1200000) }, { type: "idle" },
  ]
  assert.deepEqual(lastInputUsage(messages), { tokens: 230000, step: "last" })
  messages.push({ type: "compaction", status: "completed", tokens: { input: 320000 } })
  assert.equal(lastInputUsage(messages), undefined)
  messages.push({ type: "assistant", tokens: { input: 14000 } })
  assert.equal(lastInputUsage(messages).tokens, 14000)
  assert.equal(lastInputUsage([{ type: "assistant", content: "x".repeat(1200000) }]), undefined)
  assert.equal(lastInputUsage({ estimatedTotal: 901000 }), undefined)
})

test("Lead compaction skips active tasks and large logs, only queues once per measured step", async (t) => {
  const { ctx, pair, finish } = await fixture(t)
  let count = 0
  ctx.session.compact = () => { count++ }
  const step = { type: "assistant", id: "a", tokens: { input: 209231 }, content: [{ type: "text", text: "x".repeat(1400000) }] }
  ctx.session.context = () => ({ data: [step] })
  assert.equal(await pair.maybeCompactLead("sesA"), false)
  const job = await pair.launch(request, tool(), false)
  step.tokens.input = 230000
  assert.equal(await pair.maybeCompactLead("sesA"), false)
  finish(job.id)
  await pair.status("sesA")
  await Promise.all([pair.maybeCompactLead("sesA"), pair.maybeCompactLead("sesA")])
  assert.equal(await pair.maybeCompactLead("sesA"), false)
  assert.equal(count, 1)
  step.id = "b"
  assert.equal(await pair.maybeCompactLead("sesA"), true)
})

test("Lead outline requires read access and returns local signatures without worker calls", async (t) => {
  const { pair, prompts, permissions, write, ctx } = await fixture(t)
  write("def submit(goal):\n    return 'private body'\n", "commands.py")
  const text = await pair.outline({ files: ["commands.py", "missing.py"] }, tool())
  assert.match(text, /L1: submit\(goal\)/)
  assert.match(text, /missing.py: no index/)
  assert.doesNotMatch(text, /private body/)
  assert.equal(permissions.at(-1).action, "read")
  assert.equal(prompts.length, 0)
  ctx.permission.assert = () => { throw new Error("denied") }
  await assert.rejects(pair.outline({ files: ["commands.py"] }, tool()), /denied/)
  await assert.rejects(pair.outline({ files: ["../commands.py"] }, tool()), /outside/)
})

test("batch shares one interface, checks real wiring once and reports failure separately from component success", async (t) => {
  const { pair, ctx, prompts, write, finish, permissions } = await fixture(t, {
    checks: {
      local: [process.execPath, "--version"],
      combined: [process.execPath, "-e", "const fs=require('fs'); if(fs.readFileSync('a.txt','utf8')!==fs.readFileSync('b.txt','utf8')){console.error('interface mismatch');process.exit(1)}"],
    },
  })
  let wrong = true
  ctx.session.wait = ({ sessionID }) => {
    const first = prompts.find((p) => p.sessionID === sessionID).text.includes("task producer:")
    write(!first && wrong ? "41" : "42", first ? "a.txt" : "b.txt")
    finish(sessionID)
  }
  const input = {
    batch_id: "api", interfaces: "Producer returns decimal 42; consumer preserves the exact string.",
    integration_checks: ["combined"],
    tasks: [
      { ...request, task_key: "producer", files: ["a.txt"], inputs: [], checks: ["local"] },
      { ...request, task_key: "consumer", files: ["b.txt"], inputs: ["a.txt"], after: ["producer"], checks: ["local"] },
    ],
  }
  await assert.rejects(pair.batch({ ...input, integration_checks: ["unknown"] }, tool()), /integration_checks/)
  assert.equal(prompts.length, 0)
  const failed = await pair.batch(input, tool())
  assert.equal(failed.ok, false)
  assert.equal(failed.leadReview.state, "blocked")
  assert.equal(failed.integration.state, "failed")
  assert.match(failed.integration.results[0].output, /interface mismatch/)
  assert.equal(failed.totals.accepted, 2)
  assert.ok(prompts.every((p) => p.text.includes(input.interfaces)))
  assert.equal(permissions.filter((p) => p.action === "shell").length, 3)
  assert.equal((await pair.status("sesA")).pending, 0)
  const changed = await pair.batch({ ...input, interfaces: "A different interface" }, tool())
  assert.equal(changed.integration.state, "skipped")
  assert.match(changed.needsAttention[0].error, /different contract/)
  wrong = false
  write("reset", "a.txt")
  const passed = await pair.batch({ ...input, batch_id: "api2" }, tool())
  assert.equal(passed.integration.state, "passed")
  assert.equal(passed.ok, true)
  assert.equal(passed.leadReview.state, "required")
  assert.equal(passed.leadReview.agreedInterfaces, input.interfaces)
  assert.match(passed.leadReview.changes.diff, /-reset\n/)
  assert.match(passed.leadReview.changes.diff, /-41\n/)
  assert.equal(passed.totals.filesChanged, 2)
})

test("automatic acceptance keeps caveats and code visible to the Lead without launching another agent", async (t) => {
  const { pair, ctx, write, finish, prompts } = await fixture(t, {
    checks: { paging: [process.execPath, "-e", "const more=require('./page.cjs'); if(more(3,5)||!more(6,5))process.exit(1)"] },
  })
  const report = "Interface: more(rows, limit). " + "x".repeat(3000) + " Exactly full final page untested."
  ctx.session.context = () => [{ type: "assistant", content: report }]
  ctx.session.wait = ({ sessionID }) => { write("module.exports = (rows, limit) => rows >= limit\n", "page.cjs"); finish(sessionID) }
  const out = await pair.batch({ tasks: [{
    ...request, task_key: "page", files: ["page.cjs"], inputs: [], review: "lead", checks: ["paging"],
    objective: "Show whether another page exists", acceptance: "Exactly full final page returns false",
  }] }, tool())
  assert.equal(out.ok, true)
  assert.equal(out.leadReview.state, "required")
  assert.equal(out.leadReview.integration, "not_run")
  assert.match(out.leadReview.changes.diff, /rows >= limit/)
  assert.equal(out.accepted[0].checks, "paging=pass")
  assert.match(out.accepted[0].workerReport, /^Interface:.*[\s\S]*Exactly full final page untested\.$/)
  assert.ok(out.accepted[0].workerReport.length <= 500)
  const detail = await pair.result("sesA", { task_id: out.accepted[0].id, detail: true }, tool())
  assert.match(detail.changes.diff, /rows >= limit/)
  assert.equal(detail.workerReport.length, 2400)
  assert.match(detail.workerReport, /untested\.$/)
  assert.doesNotMatch(JSON.stringify(await pair.state()), /rows >= limit/)
  forget(detail.id)
  const evicted = await pair.result("sesA", { task_id: detail.id, detail: true }, tool())
  assert.equal(evicted.changes.unavailable, true)
  assert.equal(evicted.workerReport, detail.workerReport)
  assert.equal(prompts.length, 1)
})

test("sequential writers get one net diff, original receipts and a final check for overwritten behavior", async (t) => {
  const { pair, ctx, write, finish, prompts } = await fixture(t, {
    checks: {
      trim: [process.execPath, "-e", "require('node:assert').equal(require('./normalize.cjs')('  user  '),'user')"],
      lower: [process.execPath, "-e", "require('node:assert').equal(require('./normalize.cjs')('USER'),'user')"],
    },
  })
  write("module.exports = s => s\n", "normalize.cjs")
  let step = 0
  ctx.session.context = () => [{ type: "assistant", content: `Report ${step}`, tokens: { input: 100 } }]
  ctx.session.wait = ({ sessionID }) => {
    write(`module.exports = s => s.${++step === 1 ? "trim" : "toLowerCase"}()\n`, "normalize.cjs")
    finish(sessionID)
  }
  const task = { ...request, files: ["normalize.cjs"], inputs: [] }
  const input = {
    batch_id: "normalize",
    tasks: [
      { ...task, task_key: "lower", after: ["trim"], checks: ["lower"] },
      { ...task, task_key: "trim", checks: ["trim"] },
    ],
  }
  const out = await pair.batch(input, tool())
  assert.equal(out.totals.accepted, 2)
  assert.equal(out.ok, false)
  assert.equal(out.leadReview.state, "blocked")
  assert.equal(out.integration.state, "failed")
  assert.deepEqual(out.integration.results.map((r) => r.recheckOf), ["trim"])
  assert.equal(out.accepted[1].verification, "superseded")
  assert.equal(out.totals.added, 1)
  assert.equal(out.totals.removed, 1)
  assert.match(out.leadReview.changes.diff, /-module.exports = s => s\n\+module.exports = s => s.toLowerCase/)
  assert.doesNotMatch(out.leadReview.changes.diff, /trim/)
  const original = await pair.result("sesA", { task_id: out.accepted[1].id, detail: true }, tool())
  assert.equal(original.verification, "stale")
  assert.equal(original.workerReport, "Report 1")
  assert.match(original.changes.diff, /s\.trim\(\)/)
  assert.doesNotMatch(original.changes.diff, /toLowerCase/)
  const replay = await pair.batch(input, tool())
  assert.equal(replay.ok, false)
  assert.deepEqual(replay.leadReview, out.leadReview)
  const explicit = await pair.batch({ ...input, integration_checks: ["lower", "trim"] }, tool())
  assert.deepEqual(explicit.integration.results.map((r) => r.name), ["lower", "trim"])
  assert.ok(explicit.integration.results.every((r) => !r.recheckOf))
  assert.equal(prompts.length, 2)
})

test("viewing a stale revision never replaces the reviewed diff in the acceptance cache", async (t) => {
  const { pair, ctx, write, finish } = await fixture(t)
  ctx.session.wait = ({ sessionID }) => { write("reviewed\n"); finish(sessionID) }
  const done = await pair.run(request, tool())
  const target = { task_id: done.id, detail: true }
  write("unrelated\n")
  assert.equal((await pair.result("sesA", target, tool())).verification, "stale")
  write("reviewed\n")
  await pair.accept("sesA", "build", { task_id: done.id, revision: done.revision, evidence })
  const accepted = await pair.result("sesA", target, tool())
  assert.match(accepted.changes.diff, /\+reviewed/)
  assert.doesNotMatch(accepted.changes.diff, /unrelated/)
})

test("explicit python-tests reuses an existing read-only suite without generating test scripts", async (t) => {
  const { pair, ctx, write, finish, directory, permissions } = await fixture(t, { python: "python", maxFixes: 0 })
  write("import unittest, calc\nclass TestMath(unittest.TestCase):\n    def test_answer(self): self.assertEqual(calc.answer, 42)\n", "test_math.py")
  ctx.session.wait = ({ sessionID }) => { write("answer = 42\n", "calc.py"); finish(sessionID) }
  const task = { ...request, inputs: ["test_math.py"], files: ["calc.py"], checks: ["python-syntax", "python-tests"] }
  const out = await pair.batch({ tasks: [task] }, tool())
  assert.equal(out.ok, true)
  assert.equal(out.accepted[0].checks, "python-syntax=pass, python-tests=pass")
  assert.equal(out.totals.newPythonTestFiles, 0)
  assert.deepEqual(readdirSync(directory).sort(), ["calc.py", "test_math.py"])
  const commands = permissions.filter((p) => p.action === "shell").map((p) => p.resources[0])
  assert.doesNotMatch(commands[0], /test_math/)
  assert.match(commands[1], /unittest -q test_math\.py/)
  write("# changed", "test_math.py")
  assert.equal((await pair.result("sesA", { task_id: out.accepted[0].id }, tool())).verification, "stale")
  const ordinary = await pair.run({ ...task, request_id: "default-checks", checks: [] }, tool())
  assert.deepEqual(ordinary.checks, ["python-syntax"])
})

test("Lead review flags new test files and retains peer limitations and large diff ranges", async (t) => {
  const { pair, ctx, write, finish, children } = await fixture(t)
  ctx.session.wait = async ({ sessionID }) => {
    if (children.get(sessionID).agent === "pair-reviewer") {
      await pair.verdict({ ...tool(sessionID), agent: "pair-reviewer" }, { state: "pass", report: "Only mocks inspected." })
    } else {
      write("# example\n".repeat(600), "test_math.py")
      write("# second\n", "calc_test.py")
    }
    finish(sessionID)
  }
  const out = await pair.batch({ tasks: [{ ...request, files: ["test_math.py", "calc_test.py"], review: "independent" }] }, tool())
  assert.equal(out.ok, true)
  assert.equal(out.totals.newPythonTestFiles, 2)
  assert.match(out.leadReview.testLayout, /existing suite/)
  assert.equal(out.accepted[0].reviewerReport, "Only mocks inspected.")
  assert.equal(out.leadReview.changes.truncated, true)
  assert.equal(out.leadReview.changes.diff.length, 4000)
  assert.deepEqual(out.leadReview.changes.files[1].ranges, ["L1"])
  const detail = await pair.result("sesA", { task_id: out.accepted[0].id, detail: true }, tool())
  assert.match(detail.changes.diff, /# second/)
})

test("final integration check detects external changes and always releases file claims", async (t) => {
  const { pair, ctx, directory, write, finish } = await fixture(t, {
    checks: { combined: [process.execPath, "--version"] },
  })
  ctx.session.wait = ({ sessionID }) => { write("42"); finish(sessionID) }
  ctx.permission.assert = async ({ action }) => {
    if (action !== "shell") return
    assert.ok(claimed(await pair.state(), fileKey(directory, "answer.txt")))
    write("external edit")
  }
  const out = await pair.batch({ tasks: [request], integration_checks: ["combined"] }, tool())
  assert.equal(out.integration.state, "stale")
  assert.equal(out.ok, false)
  assert.equal(claimed(await pair.state(), fileKey(directory, "answer.txt")), undefined)
})

test("pair.prompts returns exact active system prompts for all three roles", async (t) => {
  const { pair } = await fixture(t, { checks: { ok: [process.execPath, "--version"] } })
  const activePrompts = await pair.prompts("sesA")
  assert.equal(activePrompts.pinned, true)
  assert.match(activePrompts.prompts.lead, /evaluate the feedback on its merits/)
  assert.match(activePrompts.prompts.lead, /Checks: ok/)
  assert.match(activePrompts.prompts.lead, /Lead review after every completed pair_batch/)
  assert.match(activePrompts.prompts.lead, /Reuse existing tests/)
  assert.match(activePrompts.prompts.worker, /Pair Worker/)
  assert.match(activePrompts.prompts.worker, /one-off probes inline/)
  assert.doesNotMatch(activePrompts.prompts.worker, /Minimize thinking tokens/)
  assert.match(activePrompts.prompts.reviewer, /Independent read-only reviewer/)
  assert.equal(activePrompts.prompts.scout, undefined)
  await pair.setEnabled("sesA", false)
  const preview = await pair.prompts("sesA")
  assert.equal(preview.pinned, false)
})

test("shared .pair/context.md is loaded in full without a 3000-char cap, deduplicated by hash in storage, and exposed in pair.prompts", async (t) => {
  const { pair, directory } = await fixture(t)
  mkdirSync(join(directory, ".pair"), { recursive: true })
  const content = "# Jarvis Context\n" + "A".repeat(4000)
  writeFileSync(join(directory, ".pair", "context.md"), content, "utf8")
  const activePrompts = await pair.prompts("sesA")
  assert.equal(activePrompts.hasProjectContext, true)
  assert.match(activePrompts.prompts.worker, /Shared project context \(\.pair\/context\.md\):/)
  assert.match(activePrompts.prompts.worker, /# Jarvis Context/)
  assert.match(activePrompts.prompts.reviewer, /# Jarvis Context/)
  const launched = await pair.launch(request, tool(), false)
  const ledger = await pair.state()
  const task = ledger.sesA.tasks.find((item) => item.id === launched.id)
  assert.equal(task.projectContext, undefined)
  assert.equal(typeof task.projectContextHash, "string")
  assert.equal((await pair.taskContext(task)).length, content.length)
})

test("pair_batch blocks auto-accept on empty diff, unverified/syntax-only code, stale replay, and overlapping auto_accept=false tasks", async (t) => {
  const { pair, ctx, prompts, write, finish } = await fixture(t, {
    checks: { ok: [process.execPath, "--version"] },
  })

  // 1. No-op worker + unverified code file must NOT auto-accept; docs-only change DOES auto-accept
  ctx.session.wait = ({ sessionID }) => {
    finish(sessionID)
  }
  const noop = await pair.batch({
    batch_id: "guard1",
    tasks: [
      { task_key: "empty-diff", files: ["a.py"], objective: "Noop", constraints: "C", acceptance: "A", checks: ["ok"] },
    ],
  }, tool())
  assert.equal(noop.totals.accepted, 0)
  assert.equal(noop.totals.needsAttention, 1)
  assert.match(noop.needsAttention[0].next, /no file changes/)

  // 2. Unverified code file (no checks) -> needsAttention; docs-only (.md) -> auto-accepted
  ctx.session.wait = ({ sessionID }) => {
    const promptText = prompts.findLast((p) => p.sessionID === sessionID)?.text ?? ""
    if (promptText.includes("code-unverified")) write("print(1)\n", "code.py")
    if (promptText.includes("doc-only")) write("# Guide\n", "guide.md")
    finish(sessionID)
  }
  const mixed = await pair.batch({
    batch_id: "guard2",
    tasks: [
      { task_key: "code-unverified", files: ["code.py"], objective: "Code", constraints: "C", acceptance: "A" },
      { task_key: "doc-only", files: ["guide.md"], objective: "Docs", constraints: "C", acceptance: "A" },
    ],
  }, tool())
  assert.equal(mixed.totals.accepted, 1)
  assert.equal(mixed.accepted[0].key, "doc-only")
  assert.equal(mixed.totals.needsAttention, 1)
  assert.equal(mixed.needsAttention[0].key, "code-unverified")
  assert.match(mixed.needsAttention[0].next, /no behavioral check/)

  // 3. Replaying an accepted task whose file was modified afterwards (stale) must block downstream dependents
  write("v1\n", "base.md")
  ctx.session.wait = ({ sessionID }) => {
    write("v2\n", "base.md")
    finish(sessionID)
  }
  const firstRun = await pair.batch({
    batch_id: "stale1",
    tasks: [
      { task_key: "base", files: ["base.md"], objective: "Base", constraints: "C", acceptance: "A" },
    ],
  }, tool())
  assert.equal(firstRun.totals.accepted, 1)
  // Mutate base.md externally so the previously accepted revision is now stale
  write("v3-external\n", "base.md")
  const replayRun = await pair.batch({
    batch_id: "stale1",
    tasks: [
      { task_key: "base", files: ["base.md"], objective: "Base", constraints: "C", acceptance: "A" },
      { task_key: "dep", after: ["base"], files: ["dep.md"], objective: "Dep", constraints: "C", acceptance: "A" },
    ],
  }, tool())
  assert.equal(replayRun.totals.skipped, 1)
  assert.equal(replayRun.skipped[0].key, "dep")
  assert.equal(replayRun.totals.accepted, 0)
  assert.equal(replayRun.needsAttention[0].verification, "stale")

  // 4. auto_accept=false skips a sequential overlapping task instead of staling the prior unaccepted task
  ctx.session.wait = ({ sessionID }) => {
    write("step1\n", "shared.md")
    finish(sessionID)
  }
  const manual = await pair.batch({
    batch_id: "manual1",
    auto_accept: false,
    tasks: [
      { task_key: "s1", files: ["shared.md"], objective: "Step 1", constraints: "C", acceptance: "A" },
      { task_key: "s2", after: ["s1"], files: ["shared.md"], objective: "Step 2", constraints: "C", acceptance: "A" },
    ],
  }, tool())
  assert.equal(manual.totals.skipped, 1)
  assert.equal(manual.skipped[0].key, "s2")
  assert.match(manual.skipped[0].reason, /unaccepted task "s1"/)
})

test("pair_batch yields immediately when user sends a message, continues in background, and notifies on completion", async (t) => {
  const { ctx, pair, prompts, synthetics, finish, write } = await fixture(t)
  const resolvers = new Map()
  ctx.session.wait = ({ sessionID }) => new Promise((resolve) => {
    resolvers.set(sessionID, () => { finish(sessionID); resolve() })
  })

  const batchPromise = pair.batch({
    batch_id: "bg1",
    tasks: [
      { task_key: "t1", files: ["a.txt"], inputs: [], objective: "Write A", constraints: "Plain", acceptance: "A" },
      { task_key: "t2", files: ["b.txt"], inputs: [], objective: "Write B", constraints: "Plain", acceptance: "B", after: ["t1"] },
    ],
  }, tool())

  while (prompts.length < 1) await new Promise((r) => setTimeout(r, 10))
  pair.userQueued({ sessionID: "sesA", item: { type: "user", payload: { text: "Quick question" } } })

  const yielded = await batchPromise
  assert.equal(yielded.yieldedForUser, true)
  assert.deepEqual(yielded.running, ["t1"])
  assert.deepEqual(yielded.pending, ["t2"])

  // Background batch keeps running: finish t1 -> t2 launches -> finish t2 -> synthetic notice sent
  write("A", "a.txt")
  while (!resolvers.has(prompts[0].sessionID)) await new Promise((r) => setTimeout(r, 10))
  resolvers.get(prompts[0].sessionID)()
  while (prompts.length < 2) await new Promise((r) => setTimeout(r, 10))
  write("B", "b.txt")
  while (!resolvers.has(prompts[1].sessionID)) await new Promise((r) => setTimeout(r, 10))
  resolvers.get(prompts[1].sessionID)()
  while (synthetics.length < 1) await new Promise((r) => setTimeout(r, 10))

  assert.equal(synthetics[0].sessionID, "sesA")
  assert.equal(synthetics[0].resume, true)
  assert.match(synthetics[0].description, /2\/2 accepted/)
  assert.match(synthetics[0].description, /Lead review required/)
  const background = JSON.parse(synthetics[0].text.split("\n")[1])
  assert.equal(background.leadReview.state, "required")
  assert.equal(background.leadReview.changes.files.length, 2)
  pair.dispose()
})

test("pair_wait yields immediately when user sends a message and wakes Lead when worker finishes", async (t) => {
  const { ctx, pair, prompts, synthetics, finish, write } = await fixture(t)
  const resolvers = new Map()
  ctx.session.wait = ({ sessionID }) => new Promise((resolve) => {
    resolvers.set(sessionID, () => { finish(sessionID); resolve() })
  })

  await pair.launch({ ...request, request_id: "w1", task_key: "w1", files: ["a.txt"], inputs: [] }, tool(), false)
  const waitPromise = pair.join({}, tool())

  while (!resolvers.has(prompts[0].sessionID)) await new Promise((r) => setTimeout(r, 10))
  pair.userQueued({ sessionID: "sesA", item: { type: "user", payload: { text: "Hold on" } } })

  const yielded = await waitPromise
  assert.equal(yielded.yieldedForUser, true)
  assert.deepEqual(yielded.running, ["w1"])

  write("done", "a.txt")
  resolvers.get(prompts[0].sessionID)()
  while (synthetics.length < 1) await new Promise((r) => setTimeout(r, 10))

  assert.equal(synthetics[0].sessionID, "sesA")
  assert.equal(synthetics[0].resume, true)
  assert.match(synthetics[0].description, /1 task/)
  pair.dispose()
})


test("lastInputUsage tolerates null cache read/write fields", () => {
  assert.deepEqual(
    lastInputUsage([{ type: "assistant", id: "m1", tokens: { input: 50000, cache: { read: null, write: null } } }]),
    { tokens: 50000, step: "m1" },
  )
})

test("pair_batch reconciles already-finished workers before checking slots and avoids long request_id collisions", async (t) => {
  const { pair, ctx, write, finish } = await fixture(t, { maxParallel: 1 })
  // Launch a worker and finish it in OpenCode WITHOUT calling status/wait first (ledger still says running)
  const prior = await pair.launch({ ...request, request_id: "prior", task_key: "prior", files: ["prior.txt"], inputs: [] }, tool(), false)
  finish(prior.id)

  let step = 0
  ctx.session.wait = ({ sessionID }) => {
    if (++step === 1) write("a", "a.txt")
    else write("b", "b.txt")
    finish(sessionID)
  }
  const longBatch = "b".repeat(32)
  const out = await pair.batch({
    batch_id: longBatch,
    tasks: [
      { task_key: "very-long-shared-prefix-implementation-task-a", files: ["a.txt"], objective: "A", constraints: "C", acceptance: "OK" },
      { task_key: "very-long-shared-prefix-implementation-task-b", files: ["b.txt"], objective: "B", constraints: "C", acceptance: "OK" },
    ],
  }, tool())
  assert.equal(out.totals.skipped, 0)
  assert.equal(out.totals.accepted, 2)
  const ledger = await pair.state()
  const reqIds = ledger.sesA.tasks.filter((item) => item.key.startsWith("very-long")).map((item) => item.request)
  assert.equal(new Set(reqIds).size, 2)
  assert.ok(reqIds.every((id) => id.length <= 64))
})

test("pair_batch abort mid-launch produces no unhandled promise rejections", async (t) => {
  const { pair, ctx, finish } = await fixture(t, { maxParallel: 2 })
  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on("unhandledRejection", onUnhandled)
  t.after(() => process.off("unhandledRejection", onUnhandled))

  const ac = new AbortController()
  let launchCount = 0
  const origModels = ctx.model.list
  ctx.model.list = async () => {
    launchCount++
    if (launchCount === 2) {
      // Abort while second task is mid-launch and first task is already inFlight
      ac.abort()
      await new Promise((r) => setTimeout(r, 15))
    }
    return origModels()
  }
  ctx.session.wait = ({ sessionID }, opts) => new Promise((resolve, reject) => {
    opts?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true })
  })

  await assert.rejects(
    pair.batch({
      tasks: [
        { task_key: "n1", files: ["a.txt"], objective: "A", constraints: "C", acceptance: "OK" },
        { task_key: "n2", files: ["b.txt"], objective: "B", constraints: "C", acceptance: "OK" },
      ],
    }, { ...tool(), signal: ac.signal }),
    { name: "AbortError" },
  )
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(unhandled.length, 0)
  assert.ok(finish)
})

test("pair_quick_fix still auto-accepts when yielded to background for a user message", async (t) => {
  const { ctx, directory, synthetics, write, finish } = await fixture(t)
  write("41\n")
  ctx.options.projects = {
    [directory]: {
      checks: { answer: [process.execPath, "-e", "process.exit(require('fs').readFileSync('answer.txt','utf8').trim()==='42'?0:1)"] },
      checkFor: { "answer.txt": "answer" },
      quickAccept: { "answer.txt": "answer" },
    },
  }
  const pair = coordinator(ctx)
  let releaseWorker
  ctx.session.wait = ({ sessionID }) => new Promise((resolve) => {
    releaseWorker = () => { write("42\n"); finish(sessionID); resolve() }
  })

  const p = pair.quick({ file: "answer.txt", task_key: "qbg", spec: "Set 42", auto_accept: true }, tool())
  while (!releaseWorker) await new Promise((r) => setTimeout(r, 10))
  pair.userQueued({ sessionID: "sesA", item: { type: "user" } })
  const yielded = await p
  assert.equal(yielded.yieldedForUser, true)

  releaseWorker()
  while (synthetics.length < 1) await new Promise((r) => setTimeout(r, 10))
  assert.match(synthetics[0].description, /accepted/)
  const st = await pair.status("sesA")
  assert.equal(st.stats.accepted, 1)
  pair.dispose()
})

test("userQueued arriving during launch() is not missed by awaitOrYield", async (t) => {
  const { pair, ctx, synthetics, finish } = await fixture(t)
  const origPrompt = ctx.session.prompt
  let releaseWorker
  ctx.session.prompt = (input) => {
    // User sends a message while launch() is still running (before awaitOrYield starts)
    pair.userQueued({ sessionID: "sesA", item: { type: "user" } })
    return origPrompt(input)
  }
  ctx.session.wait = ({ sessionID }) => new Promise((resolve) => {
    releaseWorker = () => { finish(sessionID); resolve() }
  })

  const yielded = await pair.run(request, tool())
  assert.equal(yielded.yieldedForUser, true)
  while (!releaseWorker) await new Promise((r) => setTimeout(r, 10))
  releaseWorker()
  while (synthetics.length < 1) await new Promise((r) => setTimeout(r, 10))
  pair.dispose()
})

test("auto-repair preserves explicit per-task effort override", async (t) => {
  const { pair, ctx, children, write, finish } = await fixture(t, {
    checks: { ok: [process.execPath, "-e", "process.exit(require('fs').readFileSync('answer.txt','utf8')==='42'?0:1)"] },
  })
  ctx.model.list().find((m) => m.id === "worker").variants = [{ id: "high" }, { id: "max" }]
  await pair.save({ ...await pair.prefs(), worker: "p/worker#high" })
  const seen = []
  let runs = 0
  ctx.session.wait = ({ sessionID }) => {
    seen.push(children.get(sessionID).model.variant)
    write(++runs === 1 ? "41" : "42")
    finish(sessionID)
  }
  const done = await pair.run({ ...request, checks: ["ok"], effort: "max" }, tool())
  assert.equal(done.fixes, 1)
  assert.deepEqual(seen, ["max", "max"])
})

test("runCheck handles ENOENT without hanging, preserves UTF-8 Cyrillic, and fails empty python-tests", async (t) => {
  const { ctx, directory, write } = await fixture(t)
  const missingRes = await runCheck(ctx, tool(), "missing", ["nonexistent-binary-xyz-99999"], directory)
  assert.equal(missingRes.error, "ENOENT")

  const utf8Res = await runCheck(ctx, tool(), "utf8", [
    process.execPath, "-e", "console.error('Ошибка проверки: привет'); process.exit(1)",
  ], directory)
  assert.equal(utf8Res.code, 1)
  assert.match(utf8Res.output, /Ошибка проверки: привет/)

  write("x = 1\n", "test_empty.py")
  const zeroPy = await runCheck(ctx, tool(), "python-tests", ["python", "-B", "-m", "unittest", "-q", "test_empty.py"], directory)
  assert.notEqual(zeroPy.code, 0)
  // Also verify our exit-0 guard for Python <3.12 where unittest exits 0 on 0 tests
  const zeroExit0 = await runCheck(ctx, tool(), "python-tests", [
    process.execPath, "-e", "console.error('----------------------------------------------------------------------\\nRan 0 tests in 0.000s\\n\\nOK')",
  ], directory)
  assert.equal(zeroExit0.code, 1)
  assert.match(zeroExit0.output, /executed 0 tests/)
})

test("creating a sibling Python test file mid-flight does not break sameChecks on another task", async (t) => {
  const { pair, ctx, write, finish } = await fixture(t, { python: "python", maxFixes: 0 })
  write("def add(a, b): return a + b\n", "calc.py")
  write("import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): self.assertEqual(1, 1)\n", "test_calc.py")
  ctx.session.wait = ({ sessionID }) => {
    write("def add(a, b): return a + b\n", "calc.py")
    // Another task adds a new sibling test file while this task is running
    write("import unittest\nclass T2(unittest.TestCase):\n    def test_ok2(self): self.assertEqual(2, 2)\n", "calc_test.py")
    finish(sessionID)
  }
  const done = await pair.run({ ...request, files: ["calc.py"], inputs: [] }, tool())
  assert.equal(done.verification, "verified")
})

test("pair_verify(recover=true) recovers a blocked or failed task after direct Lead edits", async (t) => {
  const { pair, ctx, write } = await fixture(t, {
    checks: { answer: [process.execPath, "-e", "process.exit(require('fs').readFileSync('answer.txt','utf8')==='42'?0:1)"] },
  })
  const origPrompt = ctx.session.prompt
  ctx.session.prompt = async (input) => {
    const admission = origPrompt(input)
    await pair.block({ ...tool(input.sessionID), agent: "pair-worker" }, "decision")
    return admission
  }
  write("41")
  const blocked = await pair.run({ ...request, checks: ["answer"] }, tool())
  assert.equal(blocked.blocker, "decision")

  // Lead edits answer.txt directly, recovers via pair_verify(recover=true), then accepts
  write("42")
  const recovered = await pair.finish({ task_id: blocked.id, recover: true }, tool(), true)
  assert.equal(recovered.blocker, undefined)
  assert.equal(recovered.verification, "verified")
  const accepted = await pair.accept("sesA", "build", { task_id: blocked.id, revision: recovered.revision, evidence })
  assert.equal(accepted.status, "accepted")
})

test("pair_result survives malformed session.context and marks truncated worker reports with head+tail", async (t) => {
  const { pair, ctx, write } = await fixture(t)
  write("42")
  ctx.session.context = () => ({ notAnArray: true })
  const done = await pair.run(request, tool())
  assert.equal(done.workerReport, undefined)

  ctx.session.context = () => [{
    type: "assistant",
    content: [{ type: "text", text: "HEAD_INFO " + "x".repeat(800) + " TAIL_CAVEAT" }],
  }]
  const receipt = await pair.result("sesA", { task_id: done.id }, tool())
  assert.match(receipt.workerReport, /^HEAD_INFO/)
  assert.match(receipt.workerReport, /truncated; call pair_result\(detail=true\)/)
  assert.match(receipt.workerReport, /TAIL_CAVEAT$/)
})

test("per-workspace runtime queues isolate unrelated project directories", () => {
  const dirA = mkdtempSync(join(tmpdir(), "pair-ws-a-"))
  const dirB = mkdtempSync(join(tmpdir(), "pair-ws-b-"))
  try {
    const qA = getWorkspaceQueues(dirA)
    const qB = getWorkspaceQueues(dirB)
    assert.notEqual(qA, qB)
    assert.equal(getWorkspaceQueues(dirA), qA)
  } finally {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test("pair_fix throws clean PairError if the original child session was deleted", async (t) => {
  const { pair, ctx, write } = await fixture(t)
  write("42")
  const done = await pair.run(request, tool())
  const origGet = ctx.session.get
  ctx.session.get = ({ sessionID }) => {
    if (sessionID === done.id) throw Object.assign(new Error("gone"), { _tag: "SessionNotFoundError" })
    return origGet({ sessionID })
  }
  await assert.rejects(pair.launch({ task_id: done.id, spec: "Fix it" }, tool(), true), /no longer available/)
})


test("storage shards sessions per root, deduplicates .pair/context.md blobs, caches reads, and migrates legacy sessions-v1", async (t) => {
  const { ctx, pair, directory, write, finish } = await fixture(t)
  const gets = []
  const sets = []
  const origGet = ctx.storage.get
  const origSet = ctx.storage.set
  ctx.storage.get = (key) => { gets.push(key); return origGet(key) }
  ctx.storage.set = (key, value) => { sets.push(key); return origSet(key, value) }

  mkdirSync(join(directory, ".pair"), { recursive: true })
  const bigContext = "# Shared Architecture\n" + "Z".repeat(5000)
  writeFileSync(join(directory, ".pair", "context.md"), bigContext, "utf8")
  write("42", "a.txt")
  write("42", "b.txt")

  // Run two tasks on sesA -> only ONE context-v1 blob written, sesB shard is never rewritten
  sets.length = 0
  const t1 = await pair.run({ ...request, request_id: "s1", task_key: "s1", files: ["a.txt"], inputs: [] }, tool("sesA"))
  const t2 = await pair.run({ ...request, request_id: "s2", task_key: "s2", files: ["b.txt"], inputs: [] }, tool("sesA"))
  const contextWrites = sets.filter((k) => k.startsWith("context-v1:"))
  assert.equal(contextWrites.length, 1)
  assert.ok(!sets.includes("session-v1:sesB"))
  assert.ok(sets.includes("session-v1:sesA"))
  const storedSesA = origGet("session-v1:sesA")
  assert.ok(!JSON.stringify(storedSesA).includes("ZZZZZZ"))
  const ledger = await pair.state()
  const task1 = ledger.sesA.tasks.find((item) => item.id === t1.id)
  const task2 = ledger.sesA.tasks.find((item) => item.id === t2.id)
  assert.equal(task1.projectContextHash, task2.projectContextHash)
  assert.equal(await pair.taskContext(task1), bigContext)

  // Steady-state reads hit the in-memory cache with 0 storage.get calls
  gets.length = 0
  await pair.readState()
  await pair.readState()
  assert.equal(gets.length, 0)

  // Legacy sessions-v1 with inline projectContext migrates cleanly into sharded v2 on cold load
  const legacyBlob = {
    sesA: {
      ...storedSesA,
      tasks: [{
        ...task1,
        id: "ses_pairlegacy1",
        projectContext: "# Legacy Context\n" + "L".repeat(2000),
      }],
    },
  }
  delete legacyBlob.sesA.tasks[0].projectContextHash
  origSet("sessions-v1", legacyBlob)
  const reloaded = coordinator(ctx)
  const migrated = await reloaded.state()
  const migratedTask = migrated.sesA.tasks[0]
  assert.equal(migratedTask.projectContext, undefined)
  assert.equal(typeof migratedTask.projectContextHash, "string")
  assert.match(await reloaded.taskContext(migratedTask), /# Legacy Context/)
  assert.equal(origGet("sessions-v1"), undefined)
  assert.ok(finish)
})

test("orphaned context-v1 blobs are cleaned up once no tasks reference them", async (t) => {
  const { ctx, pair, directory, write } = await fixture(t)
  const removed = []
  const origGet = ctx.storage.get
  const origRemove = ctx.storage.remove
  ctx.storage.remove = (key) => { removed.push(key); return origRemove(key) }

  mkdirSync(join(directory, ".pair"), { recursive: true })
  writeFileSync(join(directory, ".pair", "context.md"), "# Old Context v1", "utf8")
  write("1", "a.txt")
  ctx.session.context = () => [{ type: "assistant", content: [], tokens: { input: 1000 } }]
  const first = await pair.run({ ...request, request_id: "gc1", task_key: "gc1", files: ["a.txt"], inputs: [] }, tool())
  const oldHash = (await pair.state()).sesA.tasks.find((item) => item.id === first.id).projectContextHash
  const ctxKey = contextKeyFor(directory, oldHash)
  const idxKey = sessionsIndexKeyFor(directory)
  assert.ok(oldHash)
  assert.equal(origGet(ctxKey), "# Old Context v1")

  // Continue warm from first -> first is superseded (drops its ref) and second inherits oldHash (still referenced!)
  const second = await pair.run({ ...request, request_id: "gc2", task_key: "gc2", files: ["a.txt"], inputs: [], continue_from: first.id }, tool())
  assert.equal(origGet(ctxKey), "# Old Context v1")
  assert.equal((await pair.state()).sesA.tasks.find((item) => item.id === second.id).projectContextHash, oldHash)
  assert.equal(removed.length, 0)

  // Once the final reference to oldHash is removed, mutate() removes the orphaned context-v1 blob via ctx.storage.remove
  const directStore = createLedgerStore(ctx, getRuntime(directory))
  await directStore.mutate((ledger, touch) => {
    for (const task of ledger.sesA.tasks) delete task.projectContextHash
    touch("sesA")
  }, "sesA")
  assert.deepEqual(removed, [ctxKey])
  assert.equal(origGet(ctxKey), undefined)
  assert.deepEqual(origGet(idxKey).contextHashes, [])
})


test("two workspaces sharing one plugin storage never overwrite each other's session index and recover orphans via scan()", async (t) => {
  const sharedDb = new Map()
  const makeEnv = async (rootID) => {
    const directory = mkdtempSync(join(tmpdir(), `pair-multi-${rootID}-`))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const location = { directory }
    const sessions = new Map([[rootID, { id: rootID, agent: "build", model: { providerID: "p", id: "other" }, location, time: {} }]])
    const ctx = {
      location,
      options: { lead: "p/lead", worker: "p/worker" },
      storage: {
        get: (key) => structuredClone(sharedDb.get(key)),
        set: (key, value) => {
          if (value == null) throw new Error("NOT NULL constraint failed: kv.value")
          sharedDb.set(key, structuredClone(value))
        },
        remove: (key) => { sharedDb.delete(key) },
        scan: ({ prefix }) => ({
          entries: [...sharedDb.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([key, value]) => ({ key, value: structuredClone(value) })),
        }),
      },
      model: { list: () => ["lead", "worker", "other"].map((id) => ({ id, providerID: "p", enabled: true, capabilities: { tools: true }, variants: [] })) },
      permission: { assert: async () => {} },
      session: {
        get: ({ sessionID }) => structuredClone(sessions.get(sessionID)),
        switchModel: ({ sessionID, model }) => { sessions.get(sessionID).model = model },
      },
    }
    return { ctx, pair: coordinator(ctx), rootID, directory }
  }

  const a = await makeEnv("sesA")
  const b = await makeEnv("sesB")
  await Promise.all([a.pair.state(), b.pair.state()])
  await a.pair.setEnabled("sesA", true)
  await b.pair.setEnabled("sesB", true)
  assert.equal((await coordinator(a.ctx).status("sesA")).enabled, true)
  assert.equal((await coordinator(b.ctx).status("sesB")).enabled, true)

  // Drop A's workspace index -> scan() recovers orphaned session-v1:sesA automatically
  sharedDb.delete(sessionsIndexKeyFor(a.directory))
  assert.equal((await coordinator(a.ctx).status("sesA")).enabled, true)
})

test("quick auto-accept refuses skipped checks, batch detects external mid-batch edits and replays sequential writers cleanly", async (t) => {
  // 1. Skipped python-tests must NOT satisfy quickAccept
  const f1 = await fixture(t, { python: "python", maxFixes: 0 })
  f1.ctx.options.projects = { [f1.directory]: { quickAccept: { "calc.py": "python-tests" } } }
  const pair1 = coordinator(f1.ctx)
  f1.write("x = 1\n", "calc.py")
  f1.ctx.session.wait = ({ sessionID }) => { f1.write("x = 2\n", "calc.py"); f1.finish(sessionID) }
  const q = await pair1.quick({
    task_key: "calc", file: "calc.py", spec: "Update x", auto_accept: true, checks: ["python-syntax", "python-tests"],
  }, tool())
  assert.equal(q.automatic, undefined)
  assert.equal(q.status, "review")
  assert.equal(q.results.find((r) => r.name === "python-tests")?.skipped, true)

  // 2. External edit to an earlier accepted file invalidates batch.ok
  const f2 = await fixture(t, { checks: { ok: [process.execPath, "--version"] } })
  let step = 0
  f2.ctx.session.wait = ({ sessionID }) => {
    if (++step === 1) f2.write("v1", "a.md")
    else { f2.write("tampered", "a.md"); f2.write("v1", "b.md") }
    f2.finish(sessionID)
  }
  const tampered = await f2.pair.batch({
    tasks: [
      { ...request, request_id: "ta", task_key: "ta", files: ["a.md"], inputs: [] },
      { ...request, request_id: "tb", task_key: "tb", files: ["b.md"], inputs: [], after: ["ta"] },
    ],
    integration_checks: ["ok"],
  }, tool())
  assert.equal(tampered.ok, false)
  assert.equal(tampered.integration.state, "stale")

  // 3. Replaying a valid sequential 2-writer batch stays ok without re-running workers
  const f3 = await fixture(t)
  let runs = 0
  f3.ctx.session.wait = ({ sessionID }) => { f3.write(`rev ${++runs}`, "seq.md"); f3.finish(sessionID) }
  const seqArgs = {
    batch_id: "seq",
    tasks: [
      { ...request, task_key: "w1", files: ["seq.md"], inputs: [] },
      { ...request, task_key: "w2", files: ["seq.md"], inputs: [], after: ["w1"] },
    ],
  }
  assert.equal((await f3.pair.batch(seqArgs, tool())).ok, true)
  const replayed = await f3.pair.batch(seqArgs, tool())
  assert.equal(replayed.ok, true)
  assert.equal(runs, 2)
})

test("reviewer receives explicit unavailable stat for >512KB files, stale reviews do not advance baseline, and verify releases checking on storage failure", async (t) => {
  // 1. >512KB file shows unavailable stat instead of "(no changes in writable files)"
  const f1 = await fixture(t)
  f1.write("a".repeat(530_000), "big.js")
  f1.ctx.session.wait = ({ sessionID }) => {
    if (f1.children.get(sessionID).agent === "pair-worker") f1.write("b".repeat(530_000), "big.js")
    f1.finish(sessionID)
  }
  await f1.pair.run({ ...request, request_id: "big", task_key: "big", files: ["big.js"], inputs: [], review: "auto" }, tool())
  assert.doesNotMatch(f1.prompts[1].text, /no changes in writable files/i)
  assert.match(f1.prompts[1].text, /unavailable|inspect directly/i)

  // 2. Edit during review round 1 must appear in review round 2
  const f2 = await fixture(t)
  let reviewRound = 0
  f2.ctx.session.wait = async ({ sessionID }) => {
    const child = f2.children.get(sessionID)
    if (child.agent === "pair-worker") f2.write("first", "a.md")
    else {
      if (++reviewRound === 1) f2.write("unseen edit", "a.md")
      await f2.pair.verdict({ ...tool(sessionID), agent: child.agent }, { state: "pass", report: "Reviewed." })
    }
    f2.finish(sessionID)
  }
  const staleRev = await f2.pair.run({ ...request, request_id: "sr", task_key: "sr", files: ["a.md"], inputs: [], review: "independent" }, tool())
  assert.equal(staleRev.verification, "stale")
  await f2.pair.finish({ task_id: staleRev.id }, tool(), true)
  assert.equal(reviewRound, 2)
  assert.match(f2.prompts.at(-1).text, /unseen edit/)

  // 3. Storage write failure in verify() releases checking lock
  const f3 = await fixture(t)
  f3.write("first", "a.md")
  const done = await f3.pair.run({ ...request, request_id: "lk", task_key: "lk", files: ["a.md"], inputs: [] }, tool())
  const origSet = f3.ctx.storage.set
  f3.ctx.storage.set = () => { throw new Error("disk full") }
  await assert.rejects(f3.pair.verify({ task_id: done.id }, tool()), /disk full/)
  f3.ctx.storage.set = origSet
  assert.equal((await f3.pair.status("sesA")).pending, 0)
  await f3.pair.verify({ task_id: done.id }, tool())
})

test("batch stop_on_failure, setup abort, manual read-only consumer, interrupted replay, and warm worker report isolation", async (t) => {
  // 1. stop_on_failure stops launching immediately on launch failure
  const f1 = await fixture(t, { maxAttempts: 1 })
  f1.write("a", "a.md")
  await f1.pair.run({ ...request, request_id: "u1", task_key: "used", files: ["a.md"], inputs: [] }, tool())
  const stopped = await f1.pair.batch({
    batch_id: "sf", stop_on_failure: true,
    tasks: [
      { ...request, task_key: "used", files: ["a.md"], inputs: [] },
      { ...request, task_key: "second", files: ["b.md"], inputs: [] },
    ],
  }, tool())
  assert.equal(f1.prompts.length, 1)
  assert.equal(stopped.skipped[0].key, "second")

  // 2. Abort during batch setup prevents any worker admission
  const f2 = await fixture(t)
  const ac = new AbortController()
  const origGet = f2.ctx.session.get
  f2.ctx.session.get = (args) => { ac.abort(); return origGet(args) }
  await assert.rejects(
    f2.pair.batch({ tasks: [{ ...request, task_key: "ab", files: ["a.md"], inputs: [] }] }, { ...tool(), signal: ac.signal }),
    { name: "AbortError" },
  )
  assert.equal(f2.prompts.length, 0)

  // 3. auto_accept=false permits read-only consumer of unaccepted producer output
  const f3 = await fixture(t)
  let s = 0
  f3.ctx.session.wait = ({ sessionID }) => { f3.write("ok", ++s === 1 ? "a.md" : "b.md"); f3.finish(sessionID) }
  const manual = await f3.pair.batch({
    auto_accept: false,
    tasks: [
      { ...request, request_id: "p1", task_key: "p1", files: ["a.md"], inputs: [] },
      { ...request, request_id: "c1", task_key: "c1", files: ["b.md"], inputs: ["a.md"], after: ["p1"] },
    ],
  }, tool())
  assert.equal(manual.totals.skipped, 0)
  assert.equal(manual.totals.needsAttention, 2)
  assert.equal(manual.leadReview.state, "required")
  assert.equal(manual.leadReview.changes.files.length, 2)

  // 4. Replaying an interrupted launch finishes outstanding checks once
  const f4 = await fixture(t, { checks: { ok: [process.execPath, "--version"] } })
  f4.write("ok", "a.md")
  const req4 = { ...request, request_id: "res", task_key: "res", files: ["a.md"], inputs: [], checks: ["ok"] }
  await f4.pair.launch(req4, tool(), false)
  const resumed = await f4.pair.run(req4, tool())
  assert.equal(f4.prompts.length, 1)
  assert.equal(resumed.verification, "verified")
  assert.equal(resumed.results.length, 1)

  // 5. Warm-continued task never overwrites the prior task's workerReport
  const f5 = await fixture(t)
  let reply = "first report"
  f5.ctx.session.context = () => [{ type: "assistant", content: reply, tokens: { input: 100 } }]
  const first = await f5.pair.run({ ...request, request_id: "w1", task_key: "w1", files: ["a.md"], inputs: [] }, tool())
  reply = "second report"
  const second = await f5.pair.run({ ...request, request_id: "w2", task_key: "w2", files: ["a.md"], inputs: [], continue_from: first.id }, tool())
  assert.equal(second.continuedFrom, first.id)
  const priorReceipt = await f5.pair.result("sesA", { task_id: first.id }, tool())
  assert.equal(priorReceipt.workerReport, "first report")
})
