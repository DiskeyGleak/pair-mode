import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { claimed, coordinator } from "./coordinator.js"
import { fileKey } from "./policy.js"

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
      set: (key, value) => store.set(key, structuredClone(value)),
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
      wait: ({ sessionID }) => finish(sessionID),
    },
  }
  const pair = coordinator(ctx)
  await Promise.all(["sesA", "sesB"].map((id) => pair.setEnabled(id, true)))
  return { ctx, pair, write, children, finish, permissions, prompts, directory }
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

test("delegation policy is pinned until reactivation and Plan cannot start work", async (t) => {
  const { pair, prompts } = await fixture(t)
  await pair.save({ ...await pair.prefs(), mode: "strict" })
  const current = await pair.status("sesA")
  assert.equal(current.mode, "auto")
  assert.equal(current.settingsChanged, true)
  await pair.setEnabled("sesA", false)
  assert.equal((await pair.setEnabled("sesA", true)).mode, "strict")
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

test("a fresh read-only reviewer can request a repair, then a different reviewer must pass the new revision", async (t) => {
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
      assert.equal(JSON.parse(prompts.at(-1).text).contract.includes("Contains 42"), true)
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
  assert.equal(new Set(reviewers).size, 2)
  assert.equal(prompts[0].sessionID, prompts[2].sessionID)
  assert.match(prompts[2].text, /41 instead of 42/)
  assert.match(done.changes.diff, /\+42/)
  assert.doesNotMatch(done.changes.diff, /41/)
  const status = await pair.status("sesA")
  assert.equal(status.total, 1)
  assert.equal(status.usage.workers.workers, 3)
  assert.equal(status.stats.changesRequested, 1)
  write("modified after peer review")
  const stale = await pair.verify({ task_id: done.id }, tool())
  await assert.rejects(pair.accept("sesA", "build", { task_id: done.id, revision: stale.revision, evidence }), /Independent/)
})

test("a large code change requires a real verdict; a silent reviewer is not a pass", async (t) => {
  const { pair, ctx, write, finish, children } = await fixture(t)
  ctx.session.wait = ({ sessionID }) => {
    if (children.get(sessionID).agent === "pair-worker") write("line of changed code\n".repeat(300), "answer.js")
    finish(sessionID)
  }
  const done = await pair.run({ ...request, files: ["answer.js"] }, tool())
  assert.equal(done.peer, "incomplete")
  assert.equal(done.changes.truncated, true)
  assert.equal(done.changes.files[0].added, 300)
  assert.equal(done.changes.diff.length, 3000)
  assert.equal((await pair.result("sesA", { task_id: done.id, detail: true }, tool())).changes.truncated, false)
  await assert.rejects(pair.accept("sesA", "build", { task_id: done.id, revision: done.revision, evidence }), /Independent/)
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
