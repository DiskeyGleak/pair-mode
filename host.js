import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { active, admit, assertRoute, briefText, claimFiles, fileKey, nativeRoute, ownedByOtherSession, readConfig, sameRoute, summary, taskKey } from './policy.js'
import { bootId, emptySession, launches, openStore, serial, StaleStoreError } from './store.js'
import { promptInfo, renderPrompt } from './prompts.js'

const workerPreset = 'pair-worker'
const allowedWorker = new Set(['read', 'edit', 'write', 'glob', 'grep'])
const nativeDelegation = new Set(['subagent', 'subagent_fork', 'workflow', 'send_message', 'interrupt_agent'])
const mutationTools = new Set(['edit', 'write', 'apply_patch'])
const worker = a => !!a && (a.session.header.agentPreset === workerPreset || a.ctx.get('agentPresets')?.composedPreset(a.ctx) === workerPreset)
const root = a => !!a && a.session.header.origin !== 'subagent' && !worker(a)
const text = value => [{ type: 'text', text: value }]
const SMALL_EDIT_MAX_LINES = 10
const SMALL_EDIT_TURN_MAX_LINES = 30
const SMALL_EDIT_TURN_MAX_EDITS = 5
const changedLines = (before, after) => before.split(/\r?\n/).length + (after ? after.split(/\r?\n/).length : 0)
const sid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value)
const fail = message => { throw new PairError(message) }
class PairError extends Error {}
const staleStore = error => error?.code === 'PAIR_STORE_STALE'
const message = error => error instanceof PairError ? error.message : 'Pair Mode could not complete the request. No fallback route was selected.'
const registry = new Map()
const declaredWorker = agent => registry.get(agent.session.header.parentSession)?.find(agent.id)
const childRoot = agent => agent.session.header.parentSession
let workingDirectoryService

// Native filesystem tools resolve relative paths against the Session's current
// working directory, not the immutable header project. Read the committed
// directory service when it is mounted, and keep the header as a conservative
// fallback for a composition that does not expose it.
const currentDirectory = agent => {
  try {
    const cwd = workingDirectoryService?.get?.(agent.session)
      ?? agent?.ctx?.get?.('workingDirectory')?.get?.(agent.session)
    if (typeof cwd === 'string' && cwd) return cwd
  } catch { /* Fall back to the header project. */ }
  return agent?.session?.header?.cwd
}

// The standard preset isolates PlanMode; read its durable protocol conservatively if the service isn't visible.
export function planBlocked(events) {
  let committed = false, entering = false, pendingCommand
  for (const { type, data } of events) {
    if (type === 'plan/mode') { committed = data.active; entering = false }
    if (type === 'command/run' && data.name === 'plan' && typeof data.args === 'string') pendingCommand = { id: data.commandId, entering: data.args.trim() !== 'off' }
    if (type === 'command/done' && pendingCommand?.id === data.commandId) {
      entering = data.kind === 'success' && pendingCommand.entering && !committed
      pendingCommand = undefined
    }
  }
  return committed || entering || pendingCommand?.entering === true
}
function planGuard(agent) {
  const presets = agent.ctx.get('agentPresets')
  const controller = presets?.serviceFor(agent, 'planMode') ?? agent.ctx.get('planMode')
  const live = controller?.get(agent)
  if (!live && (presets?.composedPreset(agent.ctx) ?? agent.session.header.agentPreset) === 'standard') fail('Native plan approval state is unavailable; Pair will not implement.')
  if (live ? live.active || live.pending === true : planBlocked(agent.session.snapshotEvents())) fail('Native plan mode is active or entering. Complete native plan review before implementing.')
}
function workerGuard(exec) {
  if (!worker(exec.agent)) return
  if (!allowedWorker.has(exec.name)) return 'Pair worker permits only read, glob, grep, edit and write.'
  if (mutationTools.has(exec.name)) {
    const task = declaredWorker(exec.agent)
    try {
      if (task?.status === 'running' || task?.status === 'starting') {
        const cwd = currentDirectory(exec.agent)
        if (cwd && task.files.includes(fileKey(cwd, exec.arguments.file_path))) return
      }
    } catch { /* Deny invalid paths. */ }
    return 'Pair worker may edit only the exact workspace files of an active Pair task.'
  }
}

const string = { type: 'string' }
const parameters = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false })
const desc = description => ({ ...string, description })
function definition(name, description, args, handler) {
  return { name, description, parameters: args, output: { schema: string, render: (_args, value) => text(value) },
    async execute(args, exec) {
      try { return await handler(args, exec) }
      catch (error) { exec.signal.throwIfAborted(); return `Not accepted: ${message(error)}` }
    } }
}

export function apply(ctx, config = {}) {
  if (config.workerToolPolicy === true) {
    ctx.inject(['tools'], local => {
      const restricted = new Map()
      const release = () => {
        for (const dispose of restricted.values()) {
          try { dispose() } catch { /* The agent may already be disposed. */ }
        }
        restricted.clear()
      }
      const restrict = agent => {
        const off = agent.ctx.tools.restrict({ allow: [...allowedWorker] })
        return typeof off === 'function' ? off : undefined
      }
      local.on('agent/created', ({ agent }) => {
        if (!worker(agent)) return
        if (typeof agent.ctx.effect !== 'function') {
          const off = restrict(agent)
          if (typeof off === 'function') restricted.set(agent, off)
          return
        }
        let off
        const dispose = agent.ctx.effect(() => { off = restrict(agent); return off }, 'Pair Mode worker tools')
        const cleanup = typeof dispose === 'function' ? dispose : off
        if (typeof cleanup === 'function') restricted.set(agent, cleanup)
      })
      if (typeof local.effect === 'function') local.effect(() => release, 'Pair Mode worker tool cleanup')
      local.tools.guard(workerGuard)
      local.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
        if (!worker(agent)) return next()
        const task = declaredWorker(agent)
        return task && active(task) && sameRoute(task.choice, modelSelection) ? next() : { kind: 'reject' }
      })
    })
    return
  }
  ctx.inject(['profileContext', 'agents', 'connection', 'commands', 'tools', 'systemPrompt', 'skills', 'llm', 'subagents', 'workingDirectory'], async host => {
    const store = await openStore(host.profileContext.home)
    const instanceId = store.instanceId
    workingDirectoryService = host.workingDirectory
    // Only short read-modify-write state transitions occupy this queue. Provider
    // validation and native launches run outside it so one slow launch cannot
    // delay settlement in an unrelated Session.
    const transition = serial()
    const draining = new Set()
    const nativeRuns = new Map()
    const recovery = new Set()
    const measured = new Map()
    const waiters = new Map()
    const lifecycle = new AbortController()
    let disposed = false
    const grants = new Map()
    const usedSmallFix = new WeakMap()
    const smallEdits = new WeakMap()
    const turnOf = new WeakMap()
    const routeWarning = new Map()
    const session = id => store.session(id) ?? emptySession()
    const getTask = (id, child) => session(id).tasks.find(t => t.id === child)
    const rootPolicy = a => root(a) && (session(a.id).enabled || draining.has(a.id) || session(a.id).tasks.some(active))
    const sync = id => {
      const tasks = session(id).tasks
      const find = child => tasks.find(t => t.id === child)
      registry.set(id, { host: instanceId, find })
      for (const notify of waiters.get(id) ?? []) notify()
    }
    const liveOtherSessions = id => Object.entries(store.state.sessions)
      .filter(([otherId]) => otherId !== id && host.agents.get(otherId))
    const launchKey = attemptId => `${store.key}\u0000${attemptId}`
    const beginLaunch = ({ attemptId, parent, child }) => {
      const entry = { key: launchKey(attemptId), attemptId, parent, child, done: Promise.withResolvers(),
        outcome: undefined, receipt: undefined, claimedBy: undefined, appliedBy: undefined }
      launches.set(entry.key, entry)
      return entry
    }
    const settleEntry = (entry, outcome, receipt) => {
      if (entry.outcome !== undefined) return
      entry.outcome = outcome
      entry.receipt = receipt
      entry.done.resolve()
    }
    const dropEntry = entry => { if (launches.get(entry.key) === entry) launches.delete(entry.key) }
    host.effect(() => () => {
      disposed = true
      lifecycle.abort()
      store.dispose()
      for (const id of Object.keys(store.state.sessions)) if (registry.get(id)?.host === instanceId) registry.delete(id)
      for (const listeners of waiters.values()) for (const wake of listeners) wake()
    }, 'Pair Mode lifecycle')
    const readPlaybook = await readFile(new URL('./skills/pair-playbook/SKILL.md', import.meta.url), 'utf8')
    host.skills.register({ name: 'pair-playbook', description: 'Pair Mode task specification, failure triage and review checklist.', source: 'bundled', content: readPlaybook.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*/, '') })
    host.systemPrompt.section({ name: 'pair-mode:kernel', order: 70, interpolate: false, text: ({ agent }) => {
      if (worker(agent)) {
        const task = declaredWorker(agent)
        return renderPrompt('cheap', task?.append ?? '')
      }
      if (!rootPolicy(agent)) return ''
      const current = session(agent.id)
      return current.enabled ? renderPrompt('smart', current.smartAppend) : 'Pair Mode is off. Do not start new delegation; wait for remaining Pair workers and report their status.'
    } })

    const verify = async (choice, signal) => {
      try { await assertRoute(host.llm, choice, signal) }
      catch (error) {
        signal?.throwIfAborted()
        const safe = /^(Provider .* is not registered\.|Exact model .* is not advertised\.|Effort .* is not offered for |The native resolver changed )/.test(error?.message ?? '')
        fail(safe ? error.message : `Cannot validate ${choice.provider}/${choice.model} at effort ${choice.effort || '(none)'}. No fallback was used.`)
      }
    }
    const snapshot = id => {
      const view = session(id)
      const config = store.state.config
      const a = host.agents.get(id)
      const available = !a || root(a)
      return { enabled: view.enabled, available, canToggle: available && !!a && (view.enabled || (a.status === 'idle' && !view.tasks.some(active))),
        smart: view.enabled ? view.smart : config.smart,
        cheap: view.enabled ? view.cheap : config.cheap,
        promptAdditionsChanged: view.enabled && ((view.smartAppend ?? '') !== (config.smartAppend ?? '') || (view.cheapAppend ?? '') !== (config.cheapAppend ?? '')),
        tasks: view.tasks.slice(-40).map(({ id: taskId, title, status, route, result, files, runs }) => ({ id: taskId, title, status, route, result, files, runs })),
        summary: summary(view.tasks), warnings: routeWarning.has(id) ? [routeWarning.get(id)] : [] }
    }
    // The filesystem tools call `workingDirectory.ensure` before resolving a
    // path; Pair uses the same committed directory for its claims and for the
    // worker's explicit launch directory.
    const ensureDirectory = async (agent, signal) => {
      const service = host.workingDirectory
      if (typeof service?.ensure === 'function') return await service.ensure(agent, signal)
      return currentDirectory(agent)
    }
    const settleTask = (parent, child, attemptId, reason) => transition(async () => {
      if (disposed) return false
      const task = getTask(parent, child)
      if (!task || !active(task) || task.runs.at(-1).id !== attemptId) return false
      const status = reason === 'completed' ? 'settled' : ['aborted', 'host-reload'].includes(reason) ? 'interrupted' : 'failed'
      const usage = measured.get(attemptId)
      await store.change(draft => {
        const t = draft.sessions[parent]?.tasks.find(x => x.id === child)
        if (!t || !active(t) || t.runs.at(-1).id !== attemptId) return
        const run = t.runs.at(-1)
        t.status = run.status = status
        t.result = `Native outcome: ${String(reason).replace(/[^a-z-]/g, '').slice(0, 40) || 'unknown'}. See native child for the report.`
        run.endedAt = Date.now()
        run.durationMs = Math.max(0, run.endedAt - run.startedAt)
        if (usage) run.observedUsage = usage
      })
      recovery.delete(attemptId)
      measured.delete(attemptId)
      sync(parent)
      return true
    })
    const finish = (parent, child, attemptId, reason) => settleTask(parent, child, attemptId, reason)
    const commitRunning = (parent, child, attemptId) => transition(async () => {
      if (disposed) return false
      const task = getTask(parent, child)
      if (!task || !active(task) || task.runs.at(-1).id !== attemptId) return false
      if (task.status !== 'running' || !task.accepted) await store.change(draft => {
        const t = draft.sessions[parent]?.tasks.find(x => x.id === child)
        if (!t || !active(t) || t.runs.at(-1).id !== attemptId) return
        t.status = t.runs.at(-1).status = 'running'
        t.accepted = true
      })
      recovery.add(attemptId)
      sync(parent)
      return true
    })
    const watchFinish = (parent, child, attempt, reason) => {
      void finish(parent, child, attempt, reason).catch(error => {
        if (staleStore(error)) return
        routeWarning.set(parent, 'Could not save worker settlement; new work remains blocked for those files.')
        host.logger.warn('Pair Mode: worker settlement could not be saved.')
      })
    }
    const watchReceipt = (parent, child, attemptId, receipt) => {
      if (!receipt) return
      void receipt.result.then(
        result => watchFinish(parent, child, attemptId, result.stopReason),
        () => watchFinish(parent, child, attemptId, 'error'),
      )
    }
    // A newer Host adopts an activation that the previous generation left in
    // `starting`. It waits for that exact launch outcome instead of guessing from
    // a timer, then commits through its own store generation.
    const adoptEntry = async (parent, child, attempt, entry) => {
      // Any generation may wait for this launch; the store fence decides which
      // one is allowed to commit, so a superseded adopter cannot drop the claim.
      entry.claimedBy ??= instanceId
      await entry.done.promise
      if (disposed) return false
      if (entry.outcome === 'accepted') {
        const committed = await commitRunning(parent, child, attempt.id)
        if (committed) watchReceipt(parent, child, attempt.id, entry.receipt)
        entry.appliedBy = instanceId
        dropEntry(entry)
        return committed
      }
      const settled = await settleTask(parent, child, attempt.id, 'start-failed')
      entry.appliedBy = instanceId
      dropEntry(entry)
      return settled
    }
    const revive = (parent, child, attempt) => transition(async () => {
      if (disposed) return false
      const task = getTask(parent, child)
      if (!task || !active(task) || task.runs.at(-1).id !== attempt) return false
      await store.change(draft => {
        const target = draft.sessions[parent]?.tasks.find(x => x.id === child)
        if (target && active(target) && target.runs.at(-1).id === attempt) {
          target.status = target.runs.at(-1).status = 'running'
          target.accepted = true
        }
      })
      recovery.add(attempt)
      sync(parent)
      return true
    }).catch(error => {
      if (staleStore(error)) return false
      routeWarning.set(parent, 'Could not restore a live Pair worker after reload; new work remains blocked for its files.')
      host.logger.warn('Pair Mode: live worker recovery could not be saved.')
      return false
    })
    // Same-process reload can miss a start/end pair. This host generation now
    // owns the scan: a pending launch is awaited, a live native child is
    // revived, and only an activation that no live process can still publish is
    // closed. No fixed grace period releases a claim.
    const reconcile = async () => {
      const jobs = []
      for (const [id, state] of Object.entries(store.state.sessions)) {
        sync(id)
        for (const task of state.tasks) {
          if (!active(task)) continue
          const attempt = task.runs.at(-1)
          if (task.status === 'starting') {
            const entry = launches.get(launchKey(attempt.id))
            if (entry && entry.appliedBy === undefined) jobs.push(adoptEntry(id, task.id, attempt, entry))
            else if (host.agents.get(task.id)) jobs.push(revive(id, task.id, attempt.id))
            else jobs.push(finish(id, task.id, attempt.id, 'host-reload'))
          } else if (host.agents.get(task.id)) recovery.add(attempt.id)
          else jobs.push(finish(id, task.id, attempt.id, 'host-reload'))
        }
      }
      for (const [key, entry] of launches) {
        if (!key.startsWith(`${store.key}\u0000`)) continue
        if (entry.appliedBy !== undefined) launches.delete(key)
      }
      await Promise.allSettled(jobs)
    }
    void reconcile().catch(error => {
      host.logger.warn(`Pair Mode: reload reconciliation failed: ${String(error?.message ?? error)}`)
    })

    const toggle = async (agent, enabled, signal) => {
      if (!root(agent)) fail('Pair Mode is available only in a live root session.')
      const id = agent.id
      const before = session(id)
      if (before.enabled === enabled) return snapshot(id)
      if (enabled) {
        if (agent.status !== 'idle' || before.tasks.some(active)) fail('Wait until the root session and its Pair workers are idle before enabling.')
        const conf = store.state.config
        await verify(conf.smart, signal)
        await verify(conf.cheap, signal)
        await transition(async () => {
          if (disposed) fail('Pair Mode is unloading.')
          const current = session(id)
          if (current.enabled === enabled) return
          if (agent.status !== 'idle' || current.tasks.some(active)) fail('The root session is no longer idle; Pair Mode was not enabled.')
          if (host.agents.get(id) !== agent) fail('The root session is no longer live; Pair Mode was not enabled.')
          signal?.throwIfAborted()
          await agent.runMaintenance(async maintenance => {
            maintenance.throwIfAborted()
            signal?.throwIfAborted()
            const prior = agent.model.current()
            if (!prior) fail('Select a working session model before enabling Pair Mode.')
            await store.change(draft => { draft.sessions[id] = { ...current, enabled: true, smart: conf.smart, cheap: conf.cheap, smartAppend: conf.smartAppend, cheapAppend: conf.cheapAppend, prior } })
            try { agent.model.select(nativeRoute(conf.smart)) }
            catch (error) {
              await store.change(draft => { if (draft.sessions[id]) draft.sessions[id].enabled = false })
              throw error
            }
          })
        })
      } else {
        signal?.throwIfAborted()
        await transition(async () => {
          if (disposed) fail('Pair Mode is unloading.')
          const current = session(id)
          if (current.enabled === enabled) return
          if (agent.status !== 'idle') draining.add(id)
          await store.change(draft => { if (draft.sessions[id]) draft.sessions[id].enabled = false })
          if (current.prior && sameRoute(current.smart, agent.model.current())) agent.model.select(current.prior)
        })
      }
      routeWarning.delete(id)
      sync(id)
      return snapshot(id)
    }

    host.commands.register({ definitionId: '@local/dsh-pair-mode', name: 'pair', description: 'Enable, disable or inspect Pair Mode in this session.', input: { hint: 'on|off|status' },
      async handler({ agent, rawInput, signal }) {
        try {
          if (!root(agent)) fail('Pair Mode is available only in a root session.')
          const command = rawInput.trim().toLowerCase() || 'status'
          if (!['on', 'off', 'status'].includes(command)) fail('Usage: /pair on|off|status')
          const view = command === 'status' ? snapshot(agent.id) : await toggle(agent, command === 'on', signal)
          const name = route => `${route.provider}/${route.model} (${route.effort || 'no explicit effort'})`
          return { kind: 'success', text: `Pair Mode ${view.enabled ? 'on' : 'off'}. Smart: ${name(view.smart)}; Cheap: ${name(view.cheap)}. ${view.summary.delegations} attempts, ${view.summary.fixRounds} fixes, ${view.summary.failures} failures/interruption(s).${view.warnings.length ? ` ${view.warnings.join(' ')}` : ''}` }
        } catch (error) { return { kind: 'error', text: message(error) } }
      } })

    // Neither generic RPC carrier is usable here. `rpc.handle` fails inside its own
    // registration effect (property access to `webServer` without that injection), and
    // the `/api` interceptor is reserved by the API gateway. An exact owner-only Fetch
    // route below `/api` is the supported transport and needs no service injection.
    const respond = async (method, payload, signal) => {
      try {
        let value
        if (method === 'getState') {
          const id = payload?.sessionId
          if (id !== undefined && !sid(id)) fail('Invalid session id.')
          const config = store.state.config
          const revision = store.state.revision
          if (id !== undefined) value = { config, prompts: promptInfo, revision, session: snapshot(id) }
          else {
            const routes = await Promise.all(host.llm.listProviders().map(async ({ id: provider }) => {
              try {
                const models = await host.llm.listModels(provider)
                const resolved = await Promise.all(models.map(async ({ id: model }) => {
                  try {
                    const info = await host.llm.resolveModelInfo(provider, model, signal)
                    return { id: model, efforts: info.reasoning?.efforts.map(e => e.id) ?? [] }
                  } catch { return undefined }
                }))
                return { provider, models: resolved.filter(Boolean) }
              } catch { return { provider, models: [] } }
            }))
            value = { config, prompts: promptInfo, revision, routes }
          }
        } else if (method === 'saveSettings') {
          let config
          try { config = readConfig(payload) } catch (error) { fail(error.message) }
          const base = payload?.revision
          if (base === undefined) fail('Reload the page to update Pair Mode settings, then save again.')
          if (!Number.isInteger(base) || base < 0) fail('Invalid settings revision.')
          await verify(config.smart, signal)
          await verify(config.cheap, signal)
          value = await transition(async () => {
            if (disposed) fail('Pair Mode is unloading.')
            if (base !== store.state.revision) fail('Settings changed elsewhere. Reload the settings and try again.')
            await store.change(draft => { draft.config = config; draft.revision++ })
            return { config, prompts: promptInfo, revision: store.state.revision }
          })
        } else if (method === 'setPair') {
          if (!sid(payload?.sessionId) || typeof payload.enabled !== 'boolean') fail('Invalid session toggle.')
          value = { session: await toggle(host.agents.get(payload.sessionId), payload.enabled, signal), config: store.state.config, prompts: promptInfo, revision: store.state.revision }
        } else fail('Unknown Pair Mode request.')
        return { ok: true, value }
      } catch (error) { return { ok: false, error: { code: 'pair-mode/rejected', message: message(error), details: {} } } }
    }
    host.connection.fetch.register({
      path: '/api/pair-mode', methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        let body
        try { body = await request.json() } catch { body = undefined }
        const method = body?.method
        const result = typeof method === 'string'
          ? await respond(method, body?.payload, request.signal)
          : { ok: false, error: { code: 'pair-mode/rejected', message: 'Invalid Pair Mode request.', details: {} } }
        return Response.json(result)
      },
    })

    host.on('agent/pre-step', async ({ agent, modelSelection, turn }, next) => {
      turnOf.set(agent, turn)
      if (root(agent) && session(agent.id).enabled && !sameRoute(session(agent.id).smart, modelSelection)) {
        routeWarning.set(agent.id, 'Session model no longer matches pinned Smart route. Switch back or turn Pair Mode off. No fallback request was made.')
        return { kind: 'reject' }
      }
      return next()
    })
    host.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') { draining.delete(agent.id); grants.delete(agent.id) }
    })
    host.on('agent/turn-stopping', async ({ agent, signal }) => {
      if (!root(agent)) return
      while (!disposed && !signal.aborted && session(agent.id).tasks.some(active)) {
        await new Promise(resolve => {
          const set = waiters.get(agent.id) ?? new Set()
          waiters.set(agent.id, set)
          const wake = () => { set.delete(wake); signal.removeEventListener('abort', wake); resolve() }
          set.add(wake)
          signal.addEventListener('abort', wake, { once: true })
        })
      }
    })
    host.tools.guard(exec => {
      const denied = workerGuard(exec)
      if (denied) return denied
      if (!rootPolicy(exec.agent)) return
      if (nativeDelegation.has(exec.name)) return 'Use Pair Mode delegation tools, or disable Pair Mode and let existing workers settle first.'
      if (!mutationTools.has(exec.name)) return
      const id = exec.agent.id
      const cwd = currentDirectory(exec.agent)
      if (!cwd) return 'Pair Mode cannot resolve the session working directory; no Smart edit was allowed.'
      const grant = grants.get(id)
      try {
        planGuard(exec.agent)
        if (session(id).enabled && exec.name === 'edit' && grant && grant.turn === turnOf.get(exec.agent) && !exec.arguments.replace_all
          && grant.file === fileKey(cwd, exec.arguments.file_path)
          && grant.before === exec.arguments.old_string && grant.after === exec.arguments.new_string
          && !session(id).tasks.some(task => active(task) && task.files.includes(grant.file))
          && !ownedByOtherSession(liveOtherSessions(id), id, grant.file)) {
          grants.delete(id)
          return
        }
        if (session(id).enabled && exec.name === 'edit' && !exec.arguments.replace_all) {
          const before = exec.arguments.old_string
          const after = exec.arguments.new_string
          if (typeof before === 'string' && before && typeof after === 'string' && before !== after) {
            const file = fileKey(cwd, exec.arguments.file_path)
            const claimed = session(id).tasks.some(task => active(task) && task.files.includes(file))
              || ownedByOtherSession(liveOtherSessions(id), id, file)
            if (!claimed) {
              const turn = turnOf.get(exec.agent)
              const prior = smallEdits.get(exec.agent)
              const state = prior && prior.turn === turn ? prior : { turn, lines: 0, edits: 0 }
              const lines = changedLines(before, after)
              if (lines <= SMALL_EDIT_MAX_LINES && state.edits < SMALL_EDIT_TURN_MAX_EDITS && state.lines + lines <= SMALL_EDIT_TURN_MAX_LINES) {
                state.lines += lines
                state.edits += 1
                smallEdits.set(exec.agent, state)
                return
              }
            }
          }
        }
      } catch { /* Deny invalid or plan-mode mutation. */ }
      return 'Smart delegates implementation. Small edits up to ten changed lines are allowed directly within the per-turn budget; request a larger exception with pair_smart_fix.'
    })

    host.on('subagent/start', info => {
      const task = getTask(info.parentSessionId, info.id)
      if (!task || !active(task)) return
      // Publication alone is not task acceptance; the launch entry, not this
      // event, decides when the attempt becomes `running`.
      nativeRuns.set(info.runId, task.runs.at(-1).id)
    })
    host.on('subagent/end', info => {
      const task = getTask(info.parentSessionId, info.id)
      const pending = task?.runs.at(-1)?.id
      // An adopted `starting` attempt can end before its new Host commits the
      // `running` transition, and this generation never saw that attempt's
      // `subagent/start`. Only a still-registered launch identifies it exactly.
      const entry = pending === undefined ? undefined : launches.get(launchKey(pending))
      const adopted = task?.status === 'starting' && entry && task.runs.at(-1).host !== instanceId ? pending : undefined
      const attempt = nativeRuns.get(info.runId) ?? (recovery.has(pending) ? pending : adopted)
      nativeRuns.delete(info.runId)
      if (attempt) watchFinish(info.parentSessionId, info.id, attempt, info.stopReason)
    })
    host.on('agent/assistant-stream', ({ agent, frame }) => {
      if (!worker(agent) || frame.type !== 'end' || frame.outcome.kind !== 'committed' || frame.outcome.eventType !== 'assistant/message') return
      const task = getTask(childRoot(agent), agent.id)
      if (!task || !active(task)) return
      const event = agent.session.snapshotEvents().findLast(e => e.seq === frame.outcome.seq)
      const usage = event?.data.usage
      if (!usage) return
      const id = task.runs.at(-1).id
      const record = measured.get(id) ?? { requestsWithUsage: 0 }
      for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
        if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) record[key] = (record[key] ?? 0) + usage[key]
      }
      record.requestsWithUsage++
      measured.set(id, record)
    })

    const launch = async (args, exec, isFix) => {
      const { agent, signal } = exec
      if (!root(agent)) fail('Only the live Smart root can delegate.')
      const id = agent.id
      const view = session(id)
      if (!view.enabled || !sameRoute(view.smart, agent.model.current())) fail('Enable Pair Mode on the pinned Smart route first.')
      planGuard(agent)
      const fix = isFix ? view.tasks.find(t => t.id === args?.task_id) : undefined
      if (isFix && (!fix || active(fix) || !fix.accepted)) fail('Select an existing, settled, native worker for a same-worker fix.')
      let title, fileNames, files, spec, launchCwd
      try {
        title = fix?.title ?? taskKey(args?.task_key)
        fileNames = fix?.fileNames ?? args?.files
        launchCwd = await ensureDirectory(agent, signal)
        if (typeof launchCwd !== 'string' || !launchCwd) fail('Cannot resolve the session working directory; no worker was started.')
        files = claimFiles(launchCwd, fileNames)
        if (fix && files.some((p, i) => p !== fix.files[i])) fail('The filesystem target changed; do not reuse this worker.')
        spec = briefText(args?.spec, isFix ? 'Failing check and narrowed fix brief' : 'Task specification')
        const otherSessions = liveOtherSessions(id).map(([, other]) => other)
        admit(view, store.state.config, title, files, fix, otherSessions)
      } catch (error) { fail(error.message) }
      const provider = host.subagents.getProvider('spawn')
      if (!provider?.capabilities.agentPreset || provider.inheritsParentContext) fail('Independent native spawn provider is unavailable.')
      const choice = fix?.choice ?? view.cheap
      await verify(choice, signal)
      await verify(view.smart, signal)
      planGuard(agent)
      signal.throwIfAborted()
      const childId = fix?.id ?? randomUUID()
      const attempt = { id: randomUUID(), status: 'starting', boot: bootId, host: instanceId, startedAt: Date.now(), promptVersion: promptInfo.cheap.version,
        approxPromptTokens: Math.ceil(renderPrompt('cheap', view.cheapAppend).length / 4) }
      const entry = beginLaunch({ attemptId: attempt.id, parent: id, child: childId })
      try {
        await transition(async () => {
          if (disposed) throw new StaleStoreError()
          if (currentDirectory(agent) !== launchCwd) fail('The session working directory changed; no worker was started. Retry the delegation.')
          await store.change(draft => {
            const work = draft.sessions[id] ?? (draft.sessions[id] = emptySession())
            const targetFix = fix ? work.tasks.find(t => t.id === childId) : undefined
            if (fix) {
              if (!targetFix || active(targetFix) || !targetFix.accepted) fail('Select an existing, settled, native worker for a same-worker fix.')
              if (targetFix.files.some((p, i) => p !== files[i])) fail('The filesystem target changed; do not reuse this worker.')
            }
            const others = Object.entries(draft.sessions).filter(([otherId]) => otherId !== id && host.agents.get(otherId)).map(([, other]) => other)
            admit(work, draft.config, title, files, targetFix, others)
            if (targetFix) {
              targetFix.status = 'starting'; targetFix.result = ''; targetFix.runs.push(attempt)
            } else work.tasks.push({ id: childId, title, status: 'starting', choice, append: view.cheapAppend, fileNames, files,
              route: `${choice.provider}/${choice.model} (${choice.effort || 'no explicit effort'})`, result: '', runs: [attempt], accepted: false })
          })
        })
      } catch (error) {
        dropEntry(entry)
        if (error instanceof PairError) fail(error.message)
        fail('Pair Mode state changed during admission. No native worker was started.')
      }
      sync(id)
      try {
        planGuard(agent)
        const launchSignal = AbortSignal.any([signal, lifecycle.signal])
        launchSignal.throwIfAborted()
        const prompt = text(`Pair task ${title}; ${fix ? 'fix round on the same task' : 'implement this spec'}.\nExact writable files: ${JSON.stringify(fileNames)}.\n\n${spec}`)
        if (fix) await host.subagents.sendMessage(agent, childId, prompt, { signal: launchSignal })
        else {
          const receipt = await host.subagents.startActivation({ provider: 'spawn', parent: agent, childId, name: `pair-${childId.slice(0, 8)}`,
            label: `Pair: ${title}`, prompt, agentPreset: workerPreset, agentOptions: nativeRoute(choice), maxDepth: 1,
            cwd: launchCwd, signal: launchSignal, delivery: 'parent' })
          settleEntry(entry, 'accepted', receipt)
          watchReceipt(id, childId, attempt.id, receipt)
        }
        if (fix) settleEntry(entry, 'accepted')
      } catch (error) {
        settleEntry(entry, 'rejected')
        if (!disposed) {
          try { await settleTask(id, childId, attempt.id, signal.aborted ? 'aborted' : 'start-failed') }
          catch (settlement) { if (!staleStore(settlement)) throw settlement }
          dropEntry(entry)
        }
        if (signal.aborted) signal.throwIfAborted()
        fail('Native worker admission failed. See native Subagents for its status; no substitute worker was started.')
      }
      if (disposed) {
        // The next Host generation adopts this entry through the store; keep it.
        return `Native Pair worker started: ${childId} (${title}). Pair Mode unloaded before the state transition was saved.`
      }
      try {
        if (!await commitRunning(id, childId, attempt.id)) {
          dropEntry(entry)
          return `Native Pair worker started: ${childId} (${title}). Inspect Pair status or native Subagents.`
        }
        entry.appliedBy = instanceId
        dropEntry(entry)
      } catch (error) {
        if (!staleStore(error)) throw error
        return `Native Pair worker started: ${childId} (${title}). A newer Pair Host will record its state.`
      }
      return `${fix ? 'Same-worker fix sent' : 'Native Pair worker started'}: ${childId} (${title}). Inspect Pair status or native Subagents.`
    }
    const when = { when: ({ agent }) => rootPolicy(agent) }
    host.tools.register(definition('pair_delegate', 'Start a Cheap worker with a scoped implementation spec.', parameters({
      task_key: desc('Stable lowercase work-item slug; reuse for all attempts on this work item.'), files: { type: 'array', items: string }, spec: desc('Objective, acceptance checks, constraints and expected report. Never include secrets.')
    }, ['task_key', 'files', 'spec']), (args, exec) => launch(args, exec, false)), when)
    host.tools.register(definition('pair_fix', 'Send the failing check and a narrowed fix to the same worker.', parameters({ task_id: string, spec: string }, ['task_id', 'spec']), (args, exec) => launch(args, exec, true)), when)
    host.tools.register(definition('pair_status', 'Inspect Pair task states, attempt counts and native results.', parameters({}, []), async (_args, { agent }) => {
      if (!root(agent)) fail('Only the root can read Pair status.')
      return JSON.stringify(snapshot(agent.id))
    }), when)
    host.tools.register(definition('pair_smart_fix', 'Flag and authorize one exact native edit for a small fix (at most ten changed lines), or a remainder in an exhausted worker scope. Small edits may also be applied directly.', parameters({
      file_path: string, old_string: string, new_string: string, reason: desc('Explain this exception to the reviewer.'), exhausted_task_id: string
    }, ['file_path', 'old_string', 'new_string', 'reason']), async (args, { agent }) => {
      const id = agent.id
      if (!root(agent) || !session(id).enabled) fail('Pair Mode must be enabled.')
      planGuard(agent)
      let file
      const cwd = currentDirectory(agent)
      if (!cwd) fail('Pair Mode cannot resolve the session working directory.')
      try { file = fileKey(cwd, args.file_path); briefText(args.reason, 'Exception reason') } catch (error) { fail(error.message) }
      if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string' || !args.old_string || args.old_string === args.new_string) fail('Supply a nonempty, exact native replacement.')
      if (session(id).tasks.some(t => active(t) && t.files.includes(file))) fail('Wait for the worker owning this file.')
      if (ownedByOtherSession(liveOtherSessions(id), id, file)) fail('Wait for the other Pair session worker owning this file.')
      const changed = changedLines(args.old_string, args.new_string)
      const task = getTask(id, args.exhausted_task_id)
      const exhausted = task?.accepted && !active(task) && task.files.includes(file) && task.runs.length - 1 >= store.state.config.maxFixRounds
      const turn = turnOf.get(agent)
      if (!exhausted && (changed > 10 || usedSmallFix.get(agent) === turn)) fail('Only one small exception (at most ten removed plus added lines) is available per turn, unless this worker exhausted its fix rounds.')
      if (!exhausted) usedSmallFix.set(agent, turn)
      grants.set(id, { file, before: args.old_string, after: args.new_string, turn })
      return `Flagged Smart exception (${exhausted ? 'fix rounds exhausted' : `${changed} removed plus added lines`}). Apply exactly the proposed edit with replace_all false; disclose the exception in the final report.`
    }), when)
  })
}
