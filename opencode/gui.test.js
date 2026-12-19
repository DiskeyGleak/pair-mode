import assert from "node:assert/strict"
import { readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import test from "node:test"

const dir = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(dir, ...parts), "utf8")

function loadGui(t, { rpcHandler }) {
  const signals = []
  const makeSignal = () => {
    const listeners = []
    const sig = {
      Connect: (fn) => listeners.push(fn),
      Fire: (...args) => { for (const fn of listeners) fn(...args) },
    }
    signals.push(sig)
    return sig
  }
  const routedChanged = makeSignal()
  const sessionsChanged = makeSignal()
  const tabsChanged = makeSignal()
  const disposing = makeSignal()
  const toasts = { success: [], error: [] }
  const session = { id: "sesA", directory: "/repo", serverId: "srv1" }
  const pages = {}
  const pills = {}
  const commands = {}

  const makeEditor = (initial = "") => {
    let text = initial
    const changed = makeSignal()
    return {
      Changed: changed,
      GetText: () => text,
      SetText: (next) => { text = next; changed.Fire(next) },
    }
  }

  const services = {
    Sessions: {
      Routed: () => session,
      Get: (id) => (id === session.id ? session : null),
      RoutedChanged: routedChanged,
      Changed: sessionsChanged,
    },
    Tabs: { List: () => [{ active: true, sessionId: session.id, directory: session.directory, server: session.serverId }], Changed: tabsChanged },
    Server: {
      RpcAsync: async (pluginId, method, input, opts) => rpcHandler(pluginId, method, input, opts),
    },
    Toast: {
      Success: (msg) => toasts.success.push(msg),
      Error: (title, msg) => toasts.error.push([title, msg]),
    },
    Dialog: { Open: () => {}, Close: () => {} },
    Layout: { OpenSettings: () => {} },
    System: { CopyText: () => {} },
    I18n: { T: (key) => key },
  }

  const ctx = {
    GetService: (name) => services[name],
    CreateSignal: makeSignal,
    CreateEditor: makeEditor,
    AddSettingsPage: (def) => { pages[def.id] = { def, refreshed: 0, Refresh() { this.refreshed++ } }; return pages[def.id] },
    AddDialog: () => {},
    AddCommand: (def) => { commands[def.id] = def },
    AddComposerPill: (def) => { pills[def.id] = { def, refreshed: 0, Refresh() { this.refreshed++ } }; return pills[def.id] },
    Disposing: disposing,
  }

  const uiProxy = new Proxy({}, {
    get: (_target, prop) => (...args) => ({ __ui: prop, args }),
  })
  const mod = { exports: {} }
  const code = read("gui", "init.js")
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (id === "@opencode/plugin") return { defineWindow: (fn) => fn }
      if (id === "@opencode/ui") return uiProxy
      throw new Error(`Unexpected require: ${id}`)
    },
    task: { defer: (fn) => queueMicrotask(fn) },
    setTimeout,
    clearTimeout,
    Object, Array, String, Number, Boolean, Error, Promise,
  }
  vm.runInNewContext(code, sandbox, { filename: "gui/init.js" })
  mod.exports(ctx)
  t.after(() => disposing.Fire())

  return { pages, pills, commands, toasts, sessionsChanged, routedChanged, session }
}

function findNode(tree, predicate) {
  if (!tree || typeof tree !== "object") return null
  if (predicate(tree)) return tree
  if (Array.isArray(tree)) {
    for (const item of tree) {
      const hit = findNode(item, predicate)
      if (hit) return hit
    }
    return null
  }
  for (const value of Object.values(tree)) {
    const hit = findNode(value, predicate)
    if (hit) return hit
  }
  return null
}

test("GUI en.json and ru.json have exact key parity and cover every static t() call in gui/init.js", () => {
  const en = JSON.parse(read("gui", "locales", "en.json"))
  const ru = JSON.parse(read("gui", "locales", "ru.json"))
  const enKeys = Object.keys(en).sort()
  const ruKeys = Object.keys(ru).sort()
  assert.deepEqual(enKeys, ruKeys)
  for (const key of enKeys) {
    assert.equal(typeof en[key], "string")
    assert.ok(en[key].trim().length > 0, `Empty en.json key: ${key}`)
    assert.equal(typeof ru[key], "string")
    assert.ok(ru[key].trim().length > 0, `Empty ru.json key: ${key}`)
  }
  const source = read("gui", "init.js")
  const used = [...source.matchAll(/\bt\("([^"]+)"\)/g)].map((m) => m[1])
  assert.ok(used.length > 30)
  for (const key of used) {
    assert.ok(Object.hasOwn(en, key), `Missing locale key in en.json: ${key}`)
  }
})

test("GUI saveSettings sends strict allowlist payload, queues rapid worker saves, and tolerates prompt refresh errors", async (t) => {
  const saves = []
  let releaseFirstSave
  let failPromptsOnSave = false
  let revision = 1

  const gui = loadGui(t, {
    async rpcHandler(_plugin, method, input) {
      if (method === "status") {
        return { ok: true, json: { output: { enabled: false, busy: false, pending: 0, tasks: [] } } }
      }
      if (method === "settings") {
        return {
          ok: true,
          json: {
            output: {
              revision,
              defaultReview: "lead",
              lead: "p/lead#high",
              worker: "p/worker#high",
              reviewer: "",
              leadNote: "",
              workerNote: "",
              maxParallel: 3,
              maxAttempts: 8,
              maxFixes: 2,
              // Legacy / unexpected extra properties that must be stripped before RPC save
              unknownLegacyProp: true,
              models: [
                { route: "p/lead", name: "Lead", variants: ["high"] },
                { route: "p/worker", name: "Worker", variants: ["high", "max"] },
                { route: "p/other", name: "Other", variants: ["max"] },
              ],
              directory: "/repo",
            },
          },
        }
      }
      if (method === "prompts") {
        if (failPromptsOnSave) return { ok: false, error: "transient prompts error" }
        return { ok: true, json: { output: { pinned: false, prompts: { lead: "L", worker: "W", reviewer: "R" } } } }
      }
      if (method === "save") {
        saves.push(input)
        if (saves.length === 1) {
          await new Promise((resolve) => { releaseFirstSave = resolve })
        }
        revision += 1
        return { ok: true, json: { output: { ...input, revision } } }
      }
      return { ok: false, error: `unexpected ${method}` }
    },
  })

  // Open settings and wait for initial load
  gui.commands.settings.run()
  await new Promise((r) => setTimeout(r, 20))
  const tree = gui.pages["pair-mode"].def.render()
  const modelSelect = findNode(tree, (n) => n?.__ui === "select" && n.args?.[0]?.key === "worker-model-select")
  const variantSelect = findNode(tree, (n) => n?.__ui === "select" && n.args?.[0]?.key === "worker-variant-select")
  assert.ok(modelSelect)
  assert.ok(variantSelect)

  // Rapidly change worker model then worker variant while first save is still in flight
  failPromptsOnSave = true
  modelSelect.args[0].onChange({ value: "p/other" })
  variantSelect.args[0].onChange({ value: "max" })
  assert.equal(saves.length, 1)
  // Strict allowlist: unknownLegacyProp, models, directory must NOT be sent
  assert.deepEqual(Object.keys(saves[0]).sort(), [
    "defaultReview", "lead", "leadNote", "maxAttempts", "maxFixes", "maxParallel", "reviewer", "revision", "worker", "workerNote",
  ])
  assert.equal(saves[0].worker, "p/other")

  releaseFirstSave()
  await new Promise((r) => setTimeout(r, 30))
  // Second queued save ran with updated revision and did not get dropped
  assert.equal(saves.length, 2)
  assert.equal(saves[1].revision, 2)
  assert.equal(saves[1].worker, "p/worker#max")
  // Save succeeded toast was still emitted despite prompts refresh failure
  assert.ok(gui.toasts.success.length >= 2)
})

test("GUI queues status refresh triggered while a prior refresh is already in flight", async (t) => {
  let statusCalls = 0
  let releaseFirst
  const gui = loadGui(t, {
    async rpcHandler(_plugin, method) {
      if (method === "status") {
        statusCalls += 1
        const n = statusCalls
        if (n === 1) await new Promise((resolve) => { releaseFirst = resolve })
        return { ok: true, json: { output: { enabled: true, busy: false, pending: n === 1 ? 1 : 0, tasks: [] } } }
      }
      return { ok: true, json: { output: {} } }
    },
  })

  await new Promise((r) => setTimeout(r, 10))
  assert.equal(statusCalls, 1)
  // Fire Sessions.Changed while initial refreshStatus is still busy
  gui.sessionsChanged.Fire({ id: "sesA" })
  releaseFirst()
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(statusCalls, 2)
})

test("GUI first-time setup allows editing both Lead and Worker in one draft when defaults are unavailable", async (t) => {
  const saves = []
  const gui = loadGui(t, {
    async rpcHandler(_plugin, method, input) {
      if (method === "status") return { ok: true, json: { output: { enabled: false, busy: false, pending: 0, tasks: [] } } }
      if (method === "prompts") return { ok: true, json: { output: { pinned: false, prompts: { lead: "L", worker: "W", reviewer: "R" } } } }
      if (method === "settings") {
        return {
          ok: true,
          json: {
            output: {
              revision: 0,
              defaultReview: "lead",
              lead: "openai/gpt-6.3-astra#high",
              worker: "deepseek/deepseek-flash#high",
              reviewer: "",
              leadNote: "",
              workerNote: "",
              maxParallel: 3,
              maxAttempts: 8,
              maxFixes: 2,
              models: [
                { route: "p/lead", name: "Lead", variants: [] },
                { route: "p/worker", name: "Worker", variants: [] },
              ],
              directory: "/repo",
            },
          },
        }
      }
      if (method === "save") {
        saves.push(input)
        return { ok: true, json: { output: { ...input, revision: 1 } } }
      }
      return { ok: false, error: `unexpected ${method}` }
    },
  })

  gui.commands.settings.run()
  await new Promise((r) => setTimeout(r, 20))
  let tree = gui.pages["pair-mode"].def.render()
  findNode(tree, (n) => n?.__ui === "select" && n.args?.[0]?.key === "lead-model-select").args[0].onChange({ value: "p/lead" })
  tree = gui.pages["pair-mode"].def.render()
  findNode(tree, (n) => n?.__ui === "select" && n.args?.[0]?.key === "worker-model-select").args[0].onChange({ value: "p/worker" })
  // Must NOT attempt an immediate save against the unavailable default Lead route
  assert.equal(saves.length, 0)
  tree = gui.pages["pair-mode"].def.render()
  const saveBtn = findNode(tree, (n) => n?.__ui === "button" && n.args?.[0]?.key === "save-settings-btn")
  assert.equal(saveBtn.args[0].disabled, false)
  saveBtn.args[0].onPress()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(saves.length, 1)
  assert.equal(saves[0].lead, "p/lead")
  assert.equal(saves[0].worker, "p/worker")
})

test("bundled server.js is fresh relative to source modules and omits legacy pair_smart_fix", () => {
  const bundlePath = join(dir, "server.js")
  const bundleStat = statSync(bundlePath)
  const sources = [
    "plugin.js", "setup.js", "coordinator.js", "ledger.js", "store.js", "acceptance.js", "yield.js", "runner.js",
    "verify.js", "batch.js", "contract.js", "policy.js", "changes.js", "shaping.js",
    "symbols.js", "context.js", "prompts.js", "rpc.js",
  ]
  for (const file of sources) {
    const srcStat = statSync(join(dir, file))
    assert.ok(bundleStat.mtimeMs + 1000 >= srcStat.mtimeMs, `server.js is older than ${file}; rebuild with npm run build:server`)
  }
  const bundleText = read("server.js")
  assert.doesNotMatch(bundleText, /pair_smart_fix/)
  assert.doesNotMatch(bundleText, /DeepSeek reviewer/i)
})
