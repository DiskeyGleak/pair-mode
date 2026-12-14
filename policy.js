import { relative, resolve, isAbsolute, sep, dirname, basename } from 'node:path'
import { realpathSync, statSync } from 'node:fs'
import { APPEND_CHAR_BUDGET } from './prompts.js'

export const defaults = Object.freeze({
  smart: Object.freeze({ provider: 'chatgpt-siwc', model: 'gpt-6.2-sol', effort: 'max' }),
  cheap: Object.freeze({ provider: 'deepseek-official', model: 'deepseek-flash', effort: 'max' }),
  maxParallel: 3, maxDelegations: 8, maxFixRounds: 2, smartAppend: '', cheapAppend: '',
})
export const active = task => ['starting', 'running'].includes(task.status)
export const nativeRoute = ({ provider, model, effort }) => ({ provider, model, ...(effort ? { reasoningEffort: effort } : {}) })
export const sameRoute = (choice, route) => route?.provider === choice.provider && route.model === choice.model && (route.reasoningEffort ?? '') === choice.effort

const fail = message => { throw new Error(message) }
const token = (value, label, pattern = /^[\w./:@+-]{1,160}$/) => typeof value === 'string' && pattern.test(value) ? value : fail(`Invalid ${label}.`)
export function readConfig(data) {
  const out = {}
  for (const role of ['smart', 'cheap']) {
    out[role] = {
      provider: token(data?.[role]?.provider, `${role} provider`), model: token(data?.[role]?.model, `${role} model`),
      effort: data?.[role]?.effort === '' ? '' : token(data?.[role]?.effort, `${role} effort`),
    }
    const append = data[`${role}Append`]
    if (typeof append !== 'string' || append.length > APPEND_CHAR_BUDGET) fail(`The ${role} append must be at most ${APPEND_CHAR_BUDGET} characters.`)
    out[`${role}Append`] = append
  }
  for (const [k, lo, hi] of [['maxParallel', 1, 8], ['maxDelegations', 1, 64], ['maxFixRounds', 0, 10]]) {
    if (!Number.isInteger(data?.[k]) || data[k] < lo || data[k] > hi) fail(`${k} must be ${lo}–${hi}.`)
    out[k] = data[k]
  }
  return out
}

export async function assertRoute(llm, route, signal) {
  signal?.throwIfAborted()
  const name = `${route.provider}/${route.model}`
  if (!llm.listProviders().some(p => p.id === route.provider)) fail(`Provider ${route.provider} is not registered. Select an available route in Pair Mode settings.`)
  if (!(await llm.listModels(route.provider)).some(m => m.id === route.model)) fail(`Exact model ${name} is not advertised. Select an available route in Pair Mode settings; no fallback was used.`)
  const info = await llm.resolveModelInfo(route.provider, route.model, signal)
  const efforts = info.reasoning?.efforts.map(e => e.id) ?? []
  if (route.effort ? !efforts.includes(route.effort) : efforts.length > 0) fail(`Effort ${route.effort || '(empty)'} is not offered for ${name}. ${efforts.length ? `Choose ${efforts.join(', ')}.` : 'This model offers no explicit effort.'}`)
  const resolved = await llm.resolveCallConfig(nativeRoute(route), signal)
  if (!sameRoute(route, resolved)) fail(`The native resolver changed ${name} or its effort; no fallback was used.`)
  signal?.throwIfAborted()
}

export function taskKey(input) { return token(input, 'task key (use a stable lowercase slug)', /^[a-z0-9][a-z0-9-]{0,47}$/) }
export function briefText(input, label) {
  if (typeof input !== 'string' || !input.trim() || input.length > 6500) fail(`${label} must be 1–6500 characters.`)
  return input.trim()
}

const within = (root, path) => {
  const rel = relative(root, path)
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}
function resolvePhysical(path) {
  try { return realpathSync.native(path) }
  catch (error) {
    const parent = dirname(path)
    if (error.code !== 'ENOENT' || parent === path) throw error
    return resolve(resolvePhysical(parent), basename(path))
  }
}
export function fileKey(cwd, path) {
  if (!cwd || !isAbsolute(cwd) || typeof path !== 'string' || !path.trim() || path.length > 520 || /[\x00-\x1f*?<>|]/.test(path)) fail('Supply an exact file path in the workspace.')
  if (process.platform === 'win32' && (path.replace(/^[a-z]:/i, '').includes(':') || /(?:^|[\\/])[^\\/]*[. ](?:[\\/]|$)/.test(path.replace(/(?:^|[\\/])\.\.?(?=[\\/]|$)/g, '')))) fail('Use a regular file path, not a Windows alias or alternate stream.')
  const root = resolve(cwd)
  const lexical = resolve(root, path)
  if (!within(root, lexical)) fail('File is outside the workspace.')
  const physical = resolvePhysical(lexical)
  if (!within(resolvePhysical(root), physical)) fail('File resolves outside the workspace.')
  const entry = statSync(physical, { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.nlink > 1)) fail('Expected a regular, non-hardlinked file.')
  return process.platform === 'win32' ? physical.toLowerCase() : physical
}
export function claimFiles(cwd, files) {
  if (!Array.isArray(files) || !files.length || files.length > 24) fail('Declare 1–24 exact files.')
  const keys = files.map(file => fileKey(cwd, file))
  if (new Set(keys).size !== keys.length) fail('Use unique files.')
  return keys
}
export function ownedByOtherSession(sessions, sessionId, file) {
  for (const [id, session] of sessions) {
    if (id === sessionId) continue
    const task = session.tasks.find(t => active(t) && t.files.includes(file))
    if (task) return task
  }
}
export function admit(session, config, task, files, fix, otherSessions = []) {
  if (!session.enabled) fail('Pair Mode is off; no new work was started.')
  const running = session.tasks.filter(active)
  const overlap = running.find(t => t.files.some(p => files.includes(p)))
  if (overlap) fail(`Overlapping files: wait for ${overlap.id} (${overlap.title}) to settle, then retry serially.`)
  const foreign = otherSessions.flatMap(other => other.tasks.filter(active))
    .find(other => other.files.some(p => files.includes(p)))
  if (foreign) fail(`Files are already claimed by another Pair session (${foreign.title}); wait for it to settle.`)
  if (running.length >= config.maxParallel) fail(`Parallel limit ${config.maxParallel} reached; wait for a worker.`)
  const attempts = session.tasks.filter(t => t.title === task).reduce((sum, t) => sum + t.runs.length, 0)
  if (attempts >= config.maxDelegations) fail(`Delegation limit ${config.maxDelegations} reached for ${task}.`)
  if (fix && fix.runs.length - 1 >= config.maxFixRounds) fail(`Fix-round limit ${config.maxFixRounds} reached for ${fix.id}.`)
}

export function summary(tasks) {
  return {
    delegations: tasks.reduce((n, t) => n + t.runs.length, 0),
    failures: tasks.reduce((n, t) => n + t.runs.filter(r => ['failed', 'interrupted'].includes(r.status)).length, 0),
    fixRounds: tasks.reduce((n, t) => n + Math.max(0, t.runs.length - 1), 0),
  }
}
