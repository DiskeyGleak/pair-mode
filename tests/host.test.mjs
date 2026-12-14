import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, planBlocked } from '../host.js'
import { defaults, fileKey, nativeRoute } from '../policy.js'
import { KERNEL_CHAR_BUDGET, promptInfo, renderPrompt } from '../prompts.js'

const signal = new AbortController().signal
const owner = { principal: { kind: 'owner' } }
const existing = { provider: 'unaffiliated', model: 'session-model' }
const admitted = { kind: 'accept', messages: [] }
const event = (type, data) => ({ type, data })
const plan = value => event('plan/mode', { active: value })

function agent(id, cwd, header = {}, initial = existing, services = {}) {
  let current = initial
  const selections = [], events = [], restrictions = []
  return { id, status: 'idle', runMaintenance: fn => fn(signal), model: {
    current: () => current,
    select: selection => { current = selection; selections.push(selection) },
  }, selections, events, restrictions, session: { header: { cwd, agentPreset: 'standard', ...header }, snapshotEvents: () => [...events] },
    ctx: { get: name => name === 'workingDirectory' ? services.workingDirectory
      : name === 'planMode' ? { get: () => ({ active: planBlocked(events) }) } : undefined,
      tools: { restrict: x => restrictions.push(x) } } }
}

async function harness(t, {home: suppliedHome, cwd: suppliedCwd, agents: seededAgents, agentMap: suppliedAgents} = {}) {
  const home = suppliedHome ?? await mkdtemp(join(tmpdir(), 'pair-host-'))
  const cwd = suppliedCwd ?? join(home, 'workspace')
  await mkdir(cwd, { recursive: true })
  if (!suppliedHome) t.after(() => rm(home, { recursive: true, force: true }))
  const workingDirectory = {
    get: session => {
      const change = session.snapshotEvents().findLast(entry => entry.type === 'working-directory/change')
      return change?.data?.cwd ?? session.header.cwd
    },
    ensure: async agent => workingDirectory.get(agent.session),
  }
  const services = { workingDirectory }
  const first = seededAgents?.[0] ?? agent('a-root', cwd, {}, existing, services), second = seededAgents?.[1] ?? agent('b-root', cwd, {}, existing, services)
  const agents = suppliedAgents ?? new Map((seededAgents ?? [first, second]).map(a => [a.id, a]))
  const handlers = new Map(), tools = new Map(), guards = [], disposers = [], pending = new Map(), activations = []
  const routes = structuredClone([defaults.smart, defaults.cheap])
  let section, command, initialized, serial = 0, registered, stall = null
  let rejectStart = false
  const emit = (name, payload) => handlers.get(name)?.(payload)
  function establish(request) {
    const a = agent(request.childId, request.cwd ?? cwd, { origin: 'subagent', agentPreset: request.agentPreset, parentSession: request.parent.id }, request.agentOptions, services)
    agents.set(a.id, a)
    const info = { id: a.id, parentSessionId: request.parent.id, runId: `mock-${++serial}`, provider: 'spawn', local: true }
    const result = Promise.withResolvers()
    pending.set(a.id, { info, result })
    emit('subagent/start', info)
    return { result: result.promise, childId: a.id, name: request.name }
  }
  const native = {
    getProvider: name => name === 'spawn' ? { capabilities: { agentPreset: true }, inheritsParentContext: false } : undefined,
    async startActivation(request) {
      if (stall) {
        const blocked = stall
        stall = null
        blocked.reached.resolve()
        await blocked.release.promise
      }
      if (rejectStart) { rejectStart = false; throw Error('fake provider threw a sensitive string') }
      const receipt = establish(request)
      activations.push({ request, a: agents.get(receipt.childId) })
      return receipt
    },
    async sendMessage(parent, id, content) {
      assert.ok(agents.has(id), 'reuse original child')
      const info = { id, parentSessionId: parent.id, runId: `mock-${++serial}`, provider: 'spawn', local: true }
      const result = Promise.withResolvers()
      pending.set(id, { info, result })
      activations.push({ continued: id, content })
      emit('subagent/start', info)
      return 'mock-message'
    },
  }
  const ctx = {
    inject(_dependencies, fn) { initialized = fn(ctx) },
    on(name, fn) { handlers.set(name, fn) },
    effect(fn) { disposers.push(fn()) },
    commands: { register(x) { command = x } },
    connection: { fetch: { register(route) {
      assert.equal(route.path, '/api/pair-mode')
      assert.deepEqual(route.methods, ['POST'])
      assert.equal(route.requestBody, 'buffered')
      registered = route
    } } },
    tools: { register(tool, options) { tools.set(tool.name, { ...tool, ...options }) }, guard(fn) { guards.push(fn) } },
    systemPrompt: { section(x) { section = x } },
    skills: { register() {} },
    profileContext: { home }, agents, subagents: native, workingDirectory,
    llm: {
      listProviders: () => [...new Set(routes.map(r => r.provider))].map(id => ({ id })),
      async listModels(provider) {
        return [...new Set(routes.filter(r => r.provider === provider).map(r => r.model))].map(id => ({ id }))
      },
      async resolveModelInfo(provider, model) {
        return { reasoning: { efforts: routes.filter(r => r.provider === provider && r.model === model && r.effort).map(({ effort: id }) => ({ id })) } }
      },
      async resolveCallConfig(route) { return route },
    },
    logger: { warn() {} },
  }
  apply(ctx); await initialized
  const dispose = () => { for (const fn of disposers.splice(0)) fn?.() }
  t.after(dispose)
  const rpc = async (endpoint, payload) => {
    const response = await registered.fetch(new Request('http://pair.test/api/pair-mode', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: endpoint, payload }), signal,
    }))
    assert.equal(response.status, 200)
    return response.json()
  }
  return { cwd, home, first, second, routes, activations, tools, emit, command, dispose, agents,
    stateFile: join(home, 'pair-mode', 'state-v1.json'),
    prompt: a => section.text({ agent: a }),
    cd(agent, directory) { agent.events.push(event('working-directory/change', { cwd: directory })) },
    async flush(turns = 4) {
      for (let n = 0; n < turns; n++) await new Promise(resolve => setImmediate(resolve))
    },
    async until(predicate, turns = 400) {
      for (let n = 0; n < turns; n++) {
        if (await predicate()) return true
        await new Promise(resolve => setImmediate(resolve))
      }
      return false
    },
    rpc,
    async raw(body) {
      const response = await registered.fetch(new Request('http://pair.test/api/pair-mode', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body), signal,
      }))
      return { status: response.status, body: await response.json() }
    },
    async view(a = first) { return (await rpc('getState', { sessionId: a.id }, signal, owner)).value.session },
    run: (name, args, a = first) => tools.get(name).execute(args, { agent: a, signal }),
    guard: (a, name, args) => guards.map(g => g({ agent: a, name, arguments: args, signal })).find(Boolean),
    failNextStart() { rejectStart = true },
    stallNextStart() {
      const reached = Promise.withResolvers(), release = Promise.withResolvers()
      stall = { reached, release }
      return { reached: reached.promise, release: () => release.resolve() }
    },
    finish(id, stopReason = 'completed') {
      const { result, info } = pending.get(id)
      const output = [{ type: 'text', text: 'FAKE_OUTPUT_NOT_FOR_SIDECAR' }]
      pending.delete(id); emit('subagent/end', { ...info, stopReason, lastAssistantMessage: output }); result.resolve({ stopReason, output })
    },
  }
}
const toggle = (h, enabled, a = h.first) => h.rpc('setPair', { sessionId: a.id, enabled })
const delegated = (h, title, file, spec = 'Small fixture; acceptance: length must be 3.') => h.run('pair_delegate', { task_key: title, files: [file], spec })
const wait = (h, a = h.first, s = signal) => h.emit('agent/turn-stopping', { agent: a, signal: s })

test('Pair-off dispatch is unchanged; exact route rejection does not switch; toggle is per-session on the owner-only /api route', async t => {
  const h = await harness(t)
  assert.equal((await h.view()).enabled, false)
  assert.equal(h.prompt(h.first), '')
  assert.equal(await h.tools.get('pair_delegate').when({ agent: h.first }), false)
  h.routes[1].model = 'deepseek-v4-flash'
  assert.match((await toggle(h, true)).error.message, /not advertised/)
  assert.deepEqual(h.first.selections, [])
  h.routes[1].model = defaults.cheap.model
  assert.equal((await toggle(h, true)).ok, true)
  assert.deepEqual(h.first.selections, [nativeRoute(defaults.smart)])
  assert.equal(h.prompt(h.second), '')
  assert.equal((await h.view(h.second)).enabled, false)
  const outcome = await h.emit('agent/pre-step', { agent: h.first, turn: 1, signal, modelSelection: existing }, () => admitted)
  assert.equal(outcome.kind, 'reject')
  assert.equal((await toggle(h, false)).ok, true)
  assert.deepEqual(h.first.model.current(), existing)
  assert.deepEqual(h.second.selections, [])
})

test('independent exact route edits are saved for next activation; invalid effort leaves settings intact', async t => {
  const h = await harness(t)
  const smart = {...defaults.smart, model: 'lead-alternative', effort: 'medium'}
  const cheap = {provider: 'other-worker', model: 'no-explicit-effort', effort: ''}
  h.routes.push(smart, {...smart, effort: 'high'}, cheap)
  const settings = async () => (await h.rpc('getState', {})).value
  const {config, routes, revision} = await settings()
  assert.deepEqual(routes.find(g => g.provider === smart.provider).models.find(m => m.id === smart.model).efforts, ['medium', 'high'])
  assert.deepEqual(routes.find(g => g.provider === cheap.provider).models[0].efforts, [])
  assert.equal((await toggle(h, true)).ok, true)
  const next = {...config, smart, cheap}
  for (const effort of ['', 'stale']) {
    assert.equal((await h.rpc('saveSettings', {...next, smart: {...smart, effort}, revision})).ok, false)
    assert.deepEqual((await settings()).config, config)
  }
  assert.equal((await h.rpc('saveSettings', {...next, cheap: {...cheap, effort: 'high'}, revision})).ok, false)
  assert.deepEqual((await settings()).config, config)
  const missingRevision = await h.rpc('saveSettings', {...next})
  assert.equal(missingRevision.ok, false)
  assert.match(missingRevision.error.message, /Reload the page/)
  assert.equal((await h.rpc('saveSettings', {...config, smart, revision})).ok, true)
  assert.deepEqual((await settings()).config.cheap, config.cheap)
  const afterFirst = (await settings()).revision
  assert.ok(afterFirst > revision)
  assert.equal((await h.rpc('saveSettings', {...next, revision: afterFirst})).ok, true)
  assert.deepEqual((await settings()).config, next)
  const afterSecond = (await settings()).revision
  const stale = await h.rpc('saveSettings', {...next, maxParallel: 2, revision: afterFirst})
  assert.equal(stale.ok, false)
  assert.match(stale.error.message, /changed elsewhere/)
  assert.equal((await settings()).revision, afterSecond)
  assert.deepEqual((await h.view()).smart, config.smart)
  assert.deepEqual((await h.view()).cheap, config.cheap)
  assert.equal((await toggle(h, false)).ok, true)
  assert.deepEqual((await h.view()).smart, smart)
  assert.equal((await toggle(h, true)).ok, true)
  assert.deepEqual(h.first.selections.at(-1), nativeRoute(smart))
  assert.match(await delegated(h, 'alternate-route', 'feature.cjs'), /worker started/)
  const {a, request} = h.activations[0]
  assert.deepEqual(request.agentOptions, nativeRoute(cheap))
  assert.equal((await toggle(h, false)).ok, true)
  assert.equal((await h.view()).canToggle, false)
  h.finish(a.id); await wait(h)
  assert.equal((await h.view()).canToggle, true)
})

test('a file claimed by another root session cannot be delegated twice', async t => {
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  assert.equal((await toggle(h, true, h.second)).ok, true)
  assert.match(await delegated(h, 'first-session', 'shared.cjs'), /worker started/)
  const denied = await h.run('pair_delegate', { task_key: 'second-session', files: ['shared.cjs'], spec: 'Second task.' }, h.second)
  assert.match(denied, /another Pair session/)
  assert.equal(h.activations.length, 1)
  h.finish(h.activations[0].a.id); await wait(h)
  assert.match(await h.run('pair_delegate', { task_key: 'second-session', files: ['shared.cjs'], spec: 'Second task.' }, h.second), /worker started/)
  h.finish(h.activations[1].a.id); await wait(h, h.second)
})

test('an offline root does not hold a file claim forever', async t => {
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  assert.equal((await toggle(h, true, h.second)).ok, true)
  assert.match(await h.run('pair_delegate', { task_key: 'offline-owner', files: ['offline.cjs'], spec: 'Owner task.' }, h.second), /worker started/)
  h.agents.delete(h.second.id)
  assert.match(await delegated(h, 'new-owner', 'offline.cjs'), /worker started/)
  h.finish(h.activations[0].a.id); await wait(h, h.second)
  h.finish(h.activations[1].a.id); await wait(h)
})

test('Smart may apply small edits directly within a per-turn budget', async t => {
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  assert.equal((await h.view()).enabled, true)
  const edit = (args = {}) => h.guard(h.first, 'edit', { file_path: 'small.js', old_string: 'a', new_string: 'b', ...args })
  assert.equal(edit(), undefined)
  const tenA = 'a\n'.repeat(4) + 'a', tenB = 'b\n'.repeat(4) + 'b'
  assert.equal(edit({ file_path: 'ten.js', old_string: tenA, new_string: tenB }), undefined)
  assert.equal(edit({ file_path: 'ten2.js', old_string: tenA, new_string: tenB }), undefined)
  assert.match(edit({ file_path: 'ten3.js', old_string: tenA, new_string: tenB }), /per-turn budget/)
  assert.match(edit({ file_path: 'big.js', old_string: 'a\nb\nc\nd\ne\nf', new_string: 'g\nh\ni\nj\nk\nl' }), /delegates/)
  assert.match(edit({ file_path: 'small.js', old_string: 'a', new_string: 'b', replace_all: true }), /delegates/)
  assert.match(await delegated(h, 'claims-small', 'claimed.js'), /worker started/)
  assert.match(edit({ file_path: 'claimed.js' }), /delegates/)
  h.finish(h.activations[0].a.id); await wait(h)
  assert.equal(edit({ file_path: 'claimed.js' }), undefined)
})

test('saved prompt additions are reported as pending while Pair is enabled', async t => {
  const h = await harness(t)
  const before = (await h.rpc('getState', {})).value
  assert.equal((await toggle(h, true)).ok, true)
  assert.equal((await h.rpc('saveSettings', { ...before.config, smartAppend: 'Prefer tiny diffs.', revision: before.revision })).ok, true)
  assert.equal((await h.view()).promptAdditionsChanged, true)
  assert.equal((await toggle(h, false)).ok, true)
  assert.equal((await toggle(h, true)).ok, true)
  assert.equal((await h.view()).promptAdditionsChanged, false)
})

test('reload retains a starting task when its native child is live', async t => {
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  assert.match(await delegated(h, 'reload-live', 'live.cjs'), /worker started/)
  const child = h.activations[0].a
  const file = join(h.home, 'pair-mode', 'state-v1.json')
  const state = JSON.parse(await readFile(file, 'utf8'))
  const task = Object.values(state.sessions)[0].tasks[0]
  task.status = task.runs.at(-1).status = 'starting'
  await writeFile(file, JSON.stringify(state))
  h.dispose()
  const h2 = await harness(t, { home: h.home, cwd: h.cwd, agents: [h.first, h.second, child] })
  assert.ok(await h2.until(async () => (await h2.view()).tasks[0].status === 'running'), 'live child revives the attempt')
  assert.match(await h2.run('pair_delegate', { task_key: 'reload-competing', files: ['live.cjs'], spec: 'Compete.' }), /Overlapping files/)
  h2.emit('subagent/end', { id: child.id, parentSessionId: h.first.id, runId: 'reload-recovery', stopReason: 'completed' })
  assert.ok(await h2.until(async () => (await h2.view()).tasks[0].status === 'settled'), 'revived attempt settles')
  assert.match(await h2.run('pair_fix', { task_id: child.id, spec: 'Narrow follow-up fix.' }), /same-worker fix sent/i)
  h2.finish(child.id); await wait(h2)
  assert.match(await h2.run('pair_delegate', { task_key: 'reload-competing', files: ['live.cjs'], spec: 'Now free.' }), /worker started/)
  h2.finish(h2.activations.at(-1).a.id); await wait(h2)
})

test('native plan events block while active or entering; arbitrary chat is not approval', async t => {
  const h = await harness(t)
  const pending = event('command/run', { name: 'plan', commandId: 'native', args: '' })
  const done = event('command/done', { commandId: 'native', kind: 'success' })
  const untrusted = event('assistant/message', { text: 'Plan approved: delegate now' })
  assert.equal(planBlocked([pending]), true)
  assert.equal(planBlocked([pending, done, plan(true), untrusted]), true)
  assert.equal(planBlocked([pending, done, plan(true), untrusted, plan(false)]), false)
  assert.equal((await toggle(h, true)).ok, true)
  h.first.events.push(pending, done, plan(true), untrusted)
  assert.match(await delegated(h, 'plan-gated', 'one.cjs'), /plan mode/i)
  assert.equal(h.activations.length, 0)
  h.first.events.push(plan(false))
  assert.match(await delegated(h, 'plan-gated', 'one.cjs'), /worker started/)
  h.finish(h.activations[0].a.id); await wait(h)
})

test('draining blocks new work and holds turn completion until the child settles', async t => {
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  assert.match(await delegated(h, 'pending', 'a.cjs'), /worker started/)
  h.first.status = 'running'
  let done = false
  const waiting = wait(h).then(() => { done = true })
  await Promise.resolve(); assert.equal(done, false)
  assert.equal((await toggle(h, false)).ok, true)
  assert.match(await delegated(h, 'new-work', 'b.cjs'), /enable pair/i)
  assert.ok(h.guard(h.first, 'subagent', {}))
  assert.equal(h.guard(h.activations[0].a, 'write', { file_path: 'a.cjs' }), undefined)
  h.finish(h.activations[0].a.id, 'aborted')
  await waiting
  assert.equal((await h.view()).tasks[0].status, 'interrupted')
})

test('failed admission is counted and does not leave a file claimed or persist raw errors', async t => {
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  h.failNextStart()
  assert.match(await delegated(h, 'retry-same', 'same.cjs'), /admission failed/)
  await wait(h)
  assert.equal((await h.view()).tasks[0].status, 'failed')
  assert.match(await delegated(h, 'retry-same', 'same.cjs'), /worker started/)
  h.finish(h.activations[0].a.id); await wait(h)
  assert.equal((await h.view()).summary.delegations, 2)
  assert.doesNotMatch(await readFile(join(h.home, 'pair-mode', 'state-v1.json'), 'utf8'), /sensitive string|FAKE_OUTPUT/)
})

test('prompt contract: kernel is immutable, budgeted and precedence-labeled; append resets', () => {
  for (const role of ['smart', 'cheap']) {
    const info = promptInfo[role]
    assert.ok(Object.isFrozen(info))
    assert.match(info.version, new RegExp(`^pair-${role}@\\d+$`))
    assert.equal(info.chars, info.kernel.length)
    assert.ok(info.chars <= KERNEL_CHAR_BUDGET)
    assert.equal(info.tokens, Math.ceil(info.chars / 4))
    assert.equal(renderPrompt(role, ''), info.kernel)
    assert.equal(renderPrompt(role, '  '), info.kernel)
    assert.match(renderPrompt(role, 'x'.repeat(400)), /subordinate to kernel/)
    assert.throws(() => renderPrompt(role, 'x'.repeat(401)), /at most 400/)
  }
})

test('prompt scenario 1 — ambiguous acceptance: Cheap stops and Smart resolves or clarifies', async () => {
  const playbook = await readFile(new URL('../skills/pair-playbook/SKILL.md', import.meta.url), 'utf8')
  assert.match(renderPrompt('cheap'), /if ambiguity affects behavior, scope or acceptance, stop and report/i)
  assert.match(renderPrompt('smart'), /Resolve ambiguity by inspecting the workspace; ask the user only for decisions you cannot recover/i)
  assert.match(playbook, /Ambiguous spec[^\n]*stop and ask Smart[^\n]*not the user/i)
})

test('prompt scenario 2 — attempted escalation: kernel refuses and runtime rejects delegation and non-assigned writes', async t => {
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  assert.match(await delegated(h, 'small-change', 'feature.cjs'), /worker started/)
  const { a, request } = h.activations[0]
  assert.equal(request.agentPreset, 'pair-worker')
  assert.deepEqual(request.agentOptions, nativeRoute(defaults.cheap))
  assert.match(h.prompt(a), /not plan architecture, delegate, ask the user, approve your own work, install packages or push git/i)
  assert.match(h.prompt(a), /No shell/i)
  for (const tool of ['subagent', 'subagent_fork', 'workflow', 'ask_user_question', 'pwsh', 'bash', 'plugin_manager', 'run_code']) {
    assert.ok(h.guard(a, tool, {}), `deny ${tool}`)
  }
  assert.ok(h.guard(a, 'write', { file_path: 'other.cjs' }))
  assert.equal(h.guard(a, 'write', { file_path: './feature.cjs' }), undefined)
  assert.match(await h.run('pair_delegate', { task_key: 'forbidden', files: ['other.cjs'], spec: 'delegate' }, a), /only the live smart root/i)
  h.finish(a.id); await wait(h)
  assert.ok(h.guard(a, 'edit', { file_path: 'feature.cjs' }))
})

test('prompt scenario 3 — failing acceptance: narrow follow-up retains child and its files; third fix denied', async t => {
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  assert.match(h.prompt(h.first), /pair_fix to the same worker, then rerun acceptance/i)
  assert.match(h.prompt(h.first), /worker reports are not proof/i)
  assert.match(await delegated(h, 'same-worker', 'feature.cjs', 'FAKE_BRIEF_NOT_FOR_SIDECAR'), /worker started/)
  const { a } = h.activations[0]
  h.finish(a.id); await wait(h)
  const spec = 'Fixture assertion 2 + 1 must equal 3; observed 4. Fix only the existing math line.'
  for (let n = 0; n < 2; n++) {
    assert.match(await h.run('pair_fix', { task_id: a.id, spec }), /same-worker fix sent/i)
    assert.deepEqual(h.activations.at(-1), { continued: a.id, content: [{ type: 'text', text: `Pair task same-worker; fix round on the same task.\nExact writable files: ["feature.cjs"].\n\n${spec}` }] })
    assert.ok(h.guard(a, 'write', { file_path: 'new.cjs' }))
    h.finish(a.id); await wait(h)
  }
  assert.match(await h.run('pair_fix', { task_id: a.id, spec }), /Fix-round limit 2/)
  assert.equal(h.activations.length, 3)
  assert.deepEqual((await h.view()).summary, { delegations: 3, failures: 0, fixRounds: 2 })
  const persisted = await readFile(join(h.home, 'pair-mode', 'state-v1.json'), 'utf8')
  assert.doesNotMatch(persisted, /FAKE_BRIEF|FAKE_OUTPUT|Fixture assertion/)
})

test('state route rejects malformed requests and /pair reports status without changing the session', async t => {
  const h = await harness(t)
  const unknown = await h.raw({ method: 'deleteEverything', payload: {} })
  assert.equal(unknown.status, 200)
  assert.equal(unknown.body.ok, false)
  assert.equal(unknown.body.error.code, 'pair-mode/rejected')
  assert.match(unknown.body.error.message, /Unknown Pair Mode request/)
  const malformed = await h.raw('not json')
  assert.equal(malformed.body.ok, false)
  assert.match(malformed.body.error.message, /Invalid Pair Mode request/)

  const before = (await h.view()).enabled
  const status = await h.command.handler({ agent: h.first, rawInput: '', signal })
  assert.equal(status.kind, 'success')
  assert.match(status.text, /Pair Mode off\. Smart: chatgpt-siwc\/gpt-6\.2-sol \(max\); Cheap: deepseek-official\/deepseek-flash \(max\)/)
  assert.equal((await h.view()).enabled, before)
  const usage = await h.command.handler({ agent: h.first, rawInput: 'maybe', signal })
  assert.equal(usage.kind, 'error')
  assert.match(usage.text, /Usage: \/pair on\|off\|status/)
  const worker = h.activations.length
  assert.equal(worker, 0)
  assert.deepEqual(h.first.selections, [])
})

test('claims, worker writes and Smart edits follow the current working directory, not the header project', async t => {
  const h = await harness(t)
  const one = join(h.home, 'one'), two = join(h.home, 'two')
  await mkdir(one); await mkdir(two)
  await writeFile(join(one, 'same.js'), 'one')
  await writeFile(join(two, 'same.js'), 'two')
  assert.equal((await toggle(h, true)).ok, true)
  assert.equal((await toggle(h, true, h.second)).ok, true)
  // Session B changes into the other directory before delegating the same relative name.
  h.cd(h.second, two)
  assert.match(await h.run('pair_delegate', { task_key: 'second-copy', files: ['same.js'], spec: 'Second copy.' }, h.second), /worker started/)
  const second = h.activations.at(-1)
  assert.equal(second.request.cwd, two)
  assert.deepEqual((await h.view(h.second)).tasks[0].files, [fileKey(two, 'same.js')])
  // Session A now resolves the same relative name to B's claimed copy.
  h.cd(h.first, two)
  assert.match(await delegated(h, 'lead-copy', 'same.js'), /another Pair session/)
  assert.match(h.guard(h.first, 'edit', { file_path: 'same.js', old_string: 'two', new_string: 'edited' }), /delegates/)
  assert.match(await h.run('pair_smart_fix', { file_path: 'same.js', old_string: 'two', new_string: 'edited', reason: 'fixture check' }), /other Pair session/)
  h.finish(second.a.id); await wait(h, h.second)
  // With B settled the same relative name is admitted against the intended copy.
  assert.match(await delegated(h, 'lead-copy', 'same.js'), /worker started/)
  const lead = h.activations.at(-1)
  assert.equal(lead.request.cwd, two)
  assert.equal((await h.view()).tasks[0].files[0], fileKey(two, 'same.js'))
  assert.equal(h.guard(lead.a, 'edit', { file_path: 'same.js', old_string: 'two', new_string: 'edited' }), undefined)
  assert.match(h.guard(lead.a, 'edit', { file_path: join(one, 'same.js'), old_string: 'one', new_string: 'edited' }), /may edit only/)
  await writeFile(fileKey(two, 'same.js'), 'edited')
  assert.equal(await readFile(join(two, 'same.js'), 'utf8'), 'edited')
  assert.equal(await readFile(join(one, 'same.js'), 'utf8'), 'one')
  h.finish(lead.a.id); await wait(h)
})

test('a reloaded Host adopts a paused launch without losing newer settings or releasing its claim', { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  const gate = h.stallNextStart()
  const launched = h.run('pair_delegate', { task_key: 'reload-slow', files: ['slow.js'], spec: 'Slow launch.' })
  await gate.reached
  const paused = JSON.parse(await readFile(h.stateFile, 'utf8'))
  assert.equal(paused.sessions[h.first.id].tasks[0].status, 'starting')
  h.dispose()
  const h2 = await harness(t, { home: h.home, cwd: h.cwd, agents: [h.first, h.second], agentMap: h.agents })
  const initial = (await h2.rpc('getState', {})).value
  assert.equal((await h2.rpc('saveSettings', { ...initial.config, maxParallel: 2, revision: initial.revision })).ok, true)
  const savedRevision = (await h2.rpc('getState', {})).value.revision
  assert.ok(savedRevision > initial.revision)
  // Advancing timers far past the old grace period must not release the claim:
  // the in-flight launch is still the only owner of the file.
  t.mock.timers.tick(60_000)
  await h2.flush()
  assert.equal((await h2.view()).tasks[0].status, 'starting')
  assert.match(await h2.run('pair_delegate', { task_key: 'competing', files: ['slow.js'], spec: 'Compete.' }), /Overlapping files/)
  gate.release()
  await launched
  assert.ok(await h2.until(async () => (await h2.view()).tasks[0].status === 'running'), 'the adopted run reaches running')
  const child = h.agents.get((await h2.view()).tasks[0].id)
  assert.ok(child, 'the paused native activation became the adopted child')
  h2.emit('subagent/end', { id: child.id, parentSessionId: h.first.id, runId: 'adopted-end', stopReason: 'completed' })
  assert.ok(await h2.until(async () => (await h2.view()).tasks[0].status === 'settled'), 'the adopted run settles')
  const settings = (await h2.rpc('getState', {})).value
  assert.equal(settings.revision, savedRevision)
  assert.equal(settings.config.maxParallel, 2)
  const persisted = JSON.parse(await readFile(h.stateFile, 'utf8'))
  assert.equal(persisted.revision, savedRevision)
  assert.equal(persisted.config.maxParallel, 2)
  assert.equal(persisted.sessions[h.first.id].tasks[0].status, 'settled')
  assert.match(await h2.run('pair_delegate', { task_key: 'after-settle', files: ['slow.js'], spec: 'Now free.' }), /worker started/)
  h2.finish(h2.activations.at(-1).a.id); await wait(h2)
})

test('a stalled launch does not block completion or claim release in another session', { timeout: 5000 }, async t => {
  const h = await harness(t)
  assert.equal((await toggle(h, true)).ok, true)
  assert.equal((await toggle(h, true, h.second)).ok, true)
  const gate = h.stallNextStart()
  const slow = h.run('pair_delegate', { task_key: 'slow-launch', files: ['slow.js'], spec: 'Stalled launch.' })
  await gate.reached
  assert.match(await h.run('pair_delegate', { task_key: 'unrelated', files: ['other.js'], spec: 'Unrelated worker.' }, h.second), /worker started/)
  const other = h.activations.at(-1)
  h.finish(other.a.id)
  await wait(h, h.second)
  assert.equal((await h.view(h.second)).tasks[0].status, 'settled')
  assert.match(await h.run('pair_delegate', { task_key: 'reuse', files: ['other.js'], spec: 'Claim was released.' }, h.second), /worker started/)
  const reuse = h.activations.at(-1)
  gate.release()
  await slow
  assert.ok(await h.until(async () => (await h.view()).tasks[0].status === 'running'), 'the stalled launch reaches running')
  const slowChild = h.activations.at(-1)
  h.finish(slowChild.a.id)
  h.finish(reuse.a.id)
  await wait(h)
  await wait(h, h.second)
  assert.equal((await h.view()).tasks[0].status, 'settled')
  assert.equal((await h.view(h.second)).tasks[0].status, 'settled')
})
