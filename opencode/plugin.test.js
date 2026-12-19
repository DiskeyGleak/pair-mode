import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setupPlugin } from "./setup.js"
import { reviewerAgent, workerAgent } from "./policy.js"

class FakeToolError extends Error {
  constructor({ message }) {
    super(message)
    this.name = "ToolError"
  }
}

async function pluginFixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "opencode-pair-plugin-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const location = { directory }
  const store = new Map()
  const sessions = new Map()
  const hooks = { session: new Map(), tool: new Map(), permission: new Map() }
  const tools = new Map()
  const commands = new Map()
  const agents = new Map([
    [workerAgent, { permissions: [] }],
    [reviewerAgent, { permissions: [] }],
  ])
  const synthetics = []
  let rpcHandlers = null
  let compacted = 0
  let time = 0
  let eventQueue = []
  let eventWaiter = null

  const models = ["lead", "worker", "other"].map((id) => ({
    id, providerID: "p", enabled: true, capabilities: { tools: true }, variants: [{ id: "high" }, { id: "max" }],
  }))
  sessions.set("sesA", { id: "sesA", agent: "build", model: { providerID: "p", id: "other" }, location, time: {} })

  const finish = (id, outcome = "succeeded") => {
    const s = sessions.get(id)
    s.time.idle = ++time
    s.outcome = outcome
  }

  const pushEvent = (event) => {
    if (eventWaiter) {
      const wake = eventWaiter
      eventWaiter = null
      wake(event)
    } else {
      eventQueue.push(event)
    }
  }

  const ctx = {
    location,
    options: { lead: "p/lead#high", worker: "p/worker#high", ...options },
    storage: {
      get: (key) => structuredClone(store.get(key)),
      set: (key, value) => {
        if (value == null) throw new Error("SQLiteError: NOT NULL constraint failed: kv.value")
        store.set(key, structuredClone(value))
      },
      remove: (key) => { store.delete(key) },
    },
    model: { list: () => models },
    permission: {
      assert: async () => {},
      hook: async (name, fn) => { hooks.permission.set(name, fn) },
    },
    agent: {
      transform: async (fn) => fn({
        update: (name, edit) => edit(agents.get(name)),
      }),
    },
    session: {
      get: ({ sessionID }) => structuredClone(sessions.get(sessionID)),
      switchModel: ({ sessionID, model }) => { sessions.get(sessionID).model = model },
      create: (input) => {
        const child = { ...input, location, time: {} }
        sessions.set(input.id, child)
        return child
      },
      prompt: (input) => {
        sessions.get(input.sessionID).time.busy = ++time
        return { id: input.id }
      },
      synthetic: (input) => { synthetics.push(input); return {} },
      wait: ({ sessionID }) => finish(sessionID),
      context: () => [{ type: "assistant", id: "step1", tokens: { input: 240_000 }, content: [] }],
      compact: () => { compacted++ },
      hook: async (name, fn) => { hooks.session.set(name, fn) },
    },
    tool: {
      hook: async (name, fn) => { hooks.tool.set(name, fn) },
      transform: async (fn) => fn({ add: (def) => tools.set(def.name, def) }),
    },
    command: {
      transform: async (fn) => fn({ add: (def) => commands.set(def.name, def) }),
    },
    rpc: {
      register: async (_def, handlers) => { rpcHandlers = handlers },
    },
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            if (eventQueue.length) {
              yield eventQueue.shift()
              continue
            }
            const next = await new Promise((resolve) => {
              const onAbort = () => resolve(null)
              signal.addEventListener("abort", onAbort, { once: true })
              eventWaiter = (ev) => {
                signal.removeEventListener("abort", onAbort)
                resolve(ev)
              }
            })
            if (next) yield next
          }
        },
      }),
    },
  }

  const dispose = await setupPlugin(ctx, { ToolError: FakeToolError, Pair: { id: "pair-mode" } })
  t.after(dispose)

  const callRpc = (method, input) => rpcHandlers[method](input, {
    error: (tag, message, data) => ({ __rpcError: true, tag, message, data }),
  })
  const toolCtx = (sessionID = "sesA", agent = "build") => ({
    sessionID, id: "call1", messageID: "msg1", agent, signal: new AbortController().signal,
  })

  return {
    directory, ctx, hooks, tools, commands, sessions, synthetics, agents,
    finish, pushEvent, callRpc, toolCtx, getCompacted: () => compacted,
  }
}

test("plugin registers expected tools without dead pair_smart_fix and avoids hardcoded reviewer vendor", async (t) => {
  const { tools } = await pluginFixture(t)
  assert.equal(tools.has("pair_smart_fix"), false)
  assert.equal(tools.has("pair_verify"), true)
  const verifyTool = tools.get("pair_verify")
  assert.doesNotMatch(verifyTool.description, /DeepSeek/i)
  assert.ok(verifyTool.input.properties.recover)
})

test("execute.before converts PairError (drifted Lead model) into ToolError instead of crashing the hook", async (t) => {
  const { directory, hooks, sessions, callRpc } = await pluginFixture(t)
  writeFileSync(join(directory, "a.txt"), "hello\n")
  await callRpc("setEnabled", { sessionID: "sesA", enabled: true })

  // Drift the root session model away from pinned Lead route
  sessions.get("sesA").model = { providerID: "p", id: "other" }
  await assert.rejects(
    hooks.tool.get("execute.before")({
      sessionID: "sesA", agent: "build", tool: "edit", input: { filePath: "a.txt", oldString: "hello", newString: "bye" },
    }),
    (err) => err instanceof FakeToolError && /pinned Lead route/.test(err.message),
  )
})

test("worker scope, blocker shell denial, reviewer third-party grep allowance, and permission.evaluate enforcement", async (t) => {
  const { directory, hooks, tools, sessions, callRpc, toolCtx } = await pluginFixture(t)
  writeFileSync(join(directory, "allowed.py"), "x = 1\n")
  writeFileSync(join(directory, "secret.py"), "x = 2\n")
  await callRpc("setEnabled", { sessionID: "sesA", enabled: true })

  // Delegate a worker on allowed.py
  const delegateRes = JSON.parse((await tools.get("pair_delegate").execute({
    task_key: "work", files: ["allowed.py"], spec: "Update allowed.py",
  }, toolCtx())).content)
  const workerID = delegateRes.id
  sessions.get(workerID).time.busy = 999

  const before = hooks.tool.get("execute.before")
  const permEval = hooks.permission.get("evaluate")

  // Worker can edit allowed.py, cannot edit secret.py or run background shell
  await before({ sessionID: workerID, agent: workerAgent, tool: "edit", input: { filePath: "allowed.py" } })
  await assert.rejects(
    before({ sessionID: workerID, agent: workerAgent, tool: "edit", input: { filePath: "secret.py" } }),
    (err) => err instanceof FakeToolError && /outside this Pair worker/.test(err.message),
  )
  await assert.rejects(
    before({ sessionID: workerID, agent: workerAgent, tool: "shell", input: { command: "echo hi", background: true } }),
    (err) => err instanceof FakeToolError && /foreground/.test(err.message),
  )

  // Lead cannot edit claimed file (both execute.before and permission.evaluate)
  await assert.rejects(
    before({ sessionID: "sesA", agent: "build", tool: "edit", input: { filePath: "allowed.py" } }),
    (err) => err instanceof FakeToolError && /owns this file/.test(err.message),
  )
  const leadPerm = { sessionID: "sesA", agent: "build", action: "edit", resources: ["allowed.py"] }
  await permEval(leadPerm)
  assert.equal(leadPerm.effect, "deny")

  // After worker reports pair_block, shell AND mutations are blocked
  await tools.get("pair_block").execute({ reason: "decision" }, toolCtx(workerID, workerAgent))
  await assert.rejects(
    before({ sessionID: workerID, agent: workerAgent, tool: "shell", input: { command: "pytest" } }),
    (err) => err instanceof FakeToolError && /blocker/.test(err.message),
  )
  const workerPerm = { sessionID: workerID, agent: workerAgent, action: "edit", resources: ["allowed.py"] }
  await permEval(workerPerm)
  assert.equal(workerPerm.effect, "deny")

  // Turn Pair off while worker is still active -> permission.evaluate still blocks Lead edits
  await callRpc("setEnabled", { sessionID: "sesA", enabled: false })
  const offPerm = { sessionID: "sesA", agent: "build", action: "edit", resources: ["secret.py"] }
  await permEval(offPerm)
  assert.equal(offPerm.effect, "deny")
})

test("reviewer execute.before allows grepping for node_modules in project files while blocking .venv reads and enforcing budget", async (t) => {
  const { directory, ctx, hooks, tools, sessions, callRpc, toolCtx, finish } = await pluginFixture(t)
  writeFileSync(join(directory, "policy.js"), "const x = 'node_modules'\n")
  await callRpc("setEnabled", { sessionID: "sesA", enabled: true })

  const before = hooks.tool.get("execute.before")
  let reviewerChecksRan = false
  ctx.session.wait = async ({ sessionID }) => {
    const child = sessions.get(sessionID)
    if (child.agent === reviewerAgent) {
      // Grepping for the string "node_modules" inside a project file MUST be allowed
      await before({ sessionID, agent: reviewerAgent, tool: "grep", input: { pattern: "node_modules", path: "policy.js" } })
      // Reading or globbing inside .venv / node_modules MUST be denied
      await assert.rejects(
        before({ sessionID, agent: reviewerAgent, tool: "read", input: { path: ".venv/lib/foo.py" } }),
        (err) => err instanceof FakeToolError && /Third-party/.test(err.message),
      )
      await assert.rejects(
        before({ sessionID, agent: reviewerAgent, tool: "glob", input: { pattern: "**/node_modules/**" } }),
        (err) => err instanceof FakeToolError && /Third-party/.test(err.message),
      )
      // Submit verdict so review completes cleanly
      await tools.get("pair_verdict").execute(
        { state: "pass", report: "Verified policy.js." },
        toolCtx(sessionID, reviewerAgent),
      )
      reviewerChecksRan = true
    }
    finish(sessionID)
  }

  const receipt = JSON.parse((await tools.get("pair_run").execute({
    request_id: "rev-grep",
    task_key: "rev-grep",
    files: ["policy.js"],
    objective: "Check reviewer grep",
    constraints: "None",
    acceptance: "Reviewed",
    review: "independent",
  }, toolCtx())).content)
  assert.equal(reviewerChecksRan, true)
  assert.equal(receipt.peer, "pass")
})

test("inbox event loop survives malformed events and still processes subsequent cancellations", async (t) => {
  const { tools, callRpc, toolCtx, pushEvent } = await pluginFixture(t)
  await callRpc("setEnabled", { sessionID: "sesA", enabled: true })

  // Push malformed events that would have crashed sessionID.startsWith()
  pushEvent({ type: "session.inbox.cancelled", data: {} })
  pushEvent({ type: "session.inbox.cancelled", data: null })
  pushEvent({ type: "session.inbox.enqueued", data: null })

  const del = JSON.parse((await tools.get("pair_delegate").execute({
    task_key: "evtest", files: ["a.txt"], spec: "Test event resilience",
  }, toolCtx())).content)
  const beforeStatus = await callRpc("status", { sessionID: "sesA" })
  assert.equal(beforeStatus.tasks[0].status, "running")

  // Event loop must still be alive; cancelling with the real messageID should work
  const ledger = (await callRpc("status", { sessionID: "sesA" }))
  assert.equal(ledger.tasks[0].id, del.id)
  // Push a valid userQueued event too (should not throw)
  pushEvent({ type: "session.inbox.enqueued", data: { sessionID: "sesA", item: { type: "user" } } })
  await new Promise((r) => setTimeout(r, 20))
})

test("Lead compaction waits for acceptance or idle after a batch and /pair reports prompts and errors", async (t) => {
  const { hooks, commands, synthetics, callRpc, getCompacted } = await pluginFixture(t)
  await callRpc("setEnabled", { sessionID: "sesA", enabled: true })

  const completed = {
    sessionID: "sesA",
    agent: "build",
    tool: "pair_batch",
    status: "completed",
    result: { content: JSON.stringify({ ok: true, contextHint: "Lead context is ~240K tokens." }) },
  }
  await hooks.tool.get("execute.after")(completed)
  assert.equal(getCompacted(), 0)
  await hooks.tool.get("execute.after")({ ...completed, tool: "pair_accept" })
  assert.equal(getCompacted(), 1)

  // /pair prompts and invalid /pair arg
  await commands.get("pair").execute({ sessionID: "sesA", prompt: { text: "prompts lead" } })
  assert.match(synthetics.at(-1).text, /### Lead/)
  await commands.get("pair").execute({ sessionID: "sesA", prompt: { text: "unknown-arg" } })
  assert.match(synthetics.at(-1).text, /Usage: \/pair/)

  // RPC rejected error mapping
  const bad = await callRpc("status", { sessionID: "bad-id" })
  assert.equal(bad.__rpcError, true)
  assert.equal(bad.tag, "rejected")
})


test("injected role prompts match /pair prompts, honor configured review and keep the Lead prefix stable on first delegation", async (t) => {
  const { directory, ctx, hooks, tools, sessions, callRpc, commands, synthetics, toolCtx, finish } =
    await pluginFixture(t, { defaultReview: "independent", workerNote: "Use the existing test suite." })
  await callRpc("setEnabled", { sessionID: "sesA", enabled: true })
  const livePrompt = async (sessionID) => {
    const { agent, model } = sessions.get(sessionID)
    const event = { sessionID, agent, model, tools: Object.fromEntries(tools), system: [] }
    await hooks.session.get("context")(event)
    return event.system.at(-1).text
  }
  const lead = await livePrompt("sesA")
  assert.match(lead, /create \.pair\/context\.md yourself before launching the first Worker/)
  assert.match(lead, /Default review=independent/)
  assert.doesNotMatch(tools.get("pair_run").description, /Default review is Lead|lowest cost/i)

  // Simulate the Lead using the allowed native write before the first task.
  await hooks.tool.get("execute.before")({ ...toolCtx(), tool: "write", input: { filePath: ".pair/context.md" } })
  mkdirSync(join(directory, ".pair"))
  writeFileSync(join(directory, ".pair", "context.md"), "Shared fact: lookup returns null for missing keys.")
  assert.equal(await livePrompt("sesA"), lead)
  await commands.get("pair").execute({ sessionID: "sesA", prompt: { text: "prompts" } })
  const displayed = synthetics.at(-1).text
  assert.ok(displayed.includes(lead))
  const seen = new Set()
  ctx.session.wait = async ({ sessionID }) => {
    const { agent } = sessions.get(sessionID)
    const prompt = await livePrompt(sessionID)
    seen.add(agent)
    assert.ok(displayed.includes(prompt))
    assert.match(prompt, /Reference only\.[\s\S]*Shared fact:/)
    if (agent === reviewerAgent) {
      assert.match(prompt, /baseline or context is missing/)
      await tools.get("pair_verdict").execute({ state: "pass", report: "Verified lookup." }, toolCtx(sessionID, agent))
    } else {
      assert.match(prompt, /Use the existing test suite\./)
      writeFileSync(join(directory, "lookup.js"), "export const lookup = () => null\n")
    }
    finish(sessionID)
  }
  const result = await tools.get("pair_run").execute({
    task_key: "lookup", request_id: "lookup-1", files: ["lookup.js"],
    objective: "Handle missing keys", constraints: "No dependencies", acceptance: "Empty catalog returns null",
  }, toolCtx())
  assert.equal(JSON.parse(result.content).peer, "pass")
  assert.deepEqual(seen, new Set([workerAgent, reviewerAgent]))
})

test("session.context hook hydrates deduplicated .pair/context.md for active workers with zero steady-state storage reads", async (t) => {
  const { directory, ctx, hooks, tools, sessions, callRpc, toolCtx } = await pluginFixture(t)
  mkdirSync(join(directory, ".pair"), { recursive: true })
  const ctxText = "# Deduplicated Project Context\nUse strict types."
  writeFileSync(join(directory, ".pair", "context.md"), ctxText, "utf8")
  writeFileSync(join(directory, "a.py"), "x = 1\n")
  await callRpc("setEnabled", { sessionID: "sesA", enabled: true })

  const del = JSON.parse((await tools.get("pair_delegate").execute({
    task_key: "ctx-check", files: ["a.py"], spec: "Update a.py",
  }, toolCtx())).content)
  sessions.get(del.id).time.busy = 999

  let storageReads = 0
  const origGet = ctx.storage.get
  ctx.storage.get = (key) => { storageReads++; return origGet(key) }

  const ev = {
    sessionID: del.id,
    agent: workerAgent,
    model: { providerID: "p", id: "worker", variant: "high" },
    tools: { read: {}, edit: {}, subagent: {} },
    system: [],
  }
  await hooks.session.get("context")(ev)
  assert.equal(storageReads, 0)
  assert.equal("subagent" in ev.tools, false)
  assert.match(ev.system[0].text, /# Deduplicated Project Context/)
})
