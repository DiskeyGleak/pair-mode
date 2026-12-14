import { mkdir, readFile, open, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { active, defaults, readConfig } from './policy.js'

export const bootId = `${process.pid}:${performance.timeOrigin}`
export const emptySession = () => ({ enabled: false, tasks: [] })
export function serial() {
  let tail = Promise.resolve()
  return task => {
    const result = tail.then(task)
    tail = result.catch(() => {})
    return result
  }
}

/**
 * A store that a newer Host instance has taken over, or one that its own Host
 * disposed, must not commit: its in-memory draft can predate newer settings and
 * task transitions written by that newer instance.
 */
export class StaleStoreError extends Error {
  constructor() {
    super('Pair Mode profile state belongs to a newer Host instance.')
    this.name = 'StaleStoreError'
    this.code = 'PAIR_STORE_STALE'
  }
}

/**
 * Process-wide coordination shared by every Host generation, including a
 * hot-reloaded module that re-evaluates this file. The durable store file is
 * the source of truth in a new process; this map only arbitrates instances
 * that coexist in one runtime.
 */
const runtimeKey = Symbol.for('@local/dsh-pair-mode/runtime')
const runtime = (() => {
  const existing = globalThis[runtimeKey]
  if (existing && existing.stores instanceof Map && existing.launches instanceof Map) return existing
  const created = { stores: new Map(), launches: new Map() }
  Object.defineProperty(globalThis, runtimeKey, { value: created, configurable: true, writable: false })
  return created
})()
/** Live `starting` launches that may still publish a native child after a reload. */
export const launches = runtime.launches

const stateKey = file => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file)

export async function openStore(home) {
  const file = resolve(join(home, 'pair-mode', 'state-v1.json'))
  const key = stateKey(file)
  let state
  let existed = true
  try { state = JSON.parse(await readFile(file, 'utf8')) }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Cannot read Pair Mode profile state; no defaults were substituted.')
    existed = false
    state = { version: 1, revision: 0, config: defaults, sessions: {} }
  }
  if (state?.version !== 1 || !state.sessions || Array.isArray(state.sessions) || typeof state.sessions !== 'object') throw new Error('Unsupported Pair Mode profile state.')
  if (state.revision === undefined) state.revision = 0
  if (!Number.isInteger(state.revision) || state.revision < 0) throw new Error('Unsupported Pair Mode profile state.')
  state.config = readConfig(state.config)
  for (const session of Object.values(state.sessions)) {
    if (typeof session?.enabled !== 'boolean' || !Array.isArray(session.tasks)) throw new Error('Invalid Pair Mode session record.')
    for (const task of session.tasks) {
      if (!Array.isArray(task.runs) || !task.runs.length || !Array.isArray(task.files)) throw new Error('Invalid Pair Mode task record.')
      const attempt = task.runs.at(-1)
      if (active(task) && attempt.boot !== bootId) {
        task.status = attempt.status = 'interrupted'
        task.result = 'Host restarted before native settlement was observed.'
        attempt.endedAt = Date.now()
      }
    }
  }
  const instanceId = randomUUID()
  // Claim before touching the file: an older instance checks this map before
  // every rename, so it cannot publish a draft that predates this generation.
  runtime.stores.set(key, instanceId)
  state.writer = instanceId
  let closed = false
  const queue = serial()
  const owned = () => !closed && runtime.stores.get(key) === instanceId
  const diskOwner = async () => {
    let raw
    try { raw = await readFile(file, 'utf8') }
    catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
    try { return JSON.parse(raw).writer }
    catch { return null }
  }
  const write = async (draft, claim = false) => {
    if (!owned()) throw new StaleStoreError()
    const dir = dirname(file)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = join(dir, `.state-${randomUUID()}.tmp`)
    try {
      const handle = await open(tmp, 'wx', 0o600)
      try { await handle.writeFile(JSON.stringify(draft, null, 2)); await handle.sync() }
      finally { await handle.close() }
      // The write may have awaited long enough for a reload (or another process)
      // to take over; a stale whole-file draft must never replace newer state.
      if (!owned()) throw new StaleStoreError()
      if (!claim) {
        const owner = await diskOwner()
        if (owner !== undefined && owner !== instanceId) throw new StaleStoreError()
      }
      if (!owned()) throw new StaleStoreError()
      await rename(tmp, file)
    } finally { await rm(tmp, { force: true }).catch(() => {}) }
  }
  if (existed) await write(state, true)
  return {
    file,
    key,
    instanceId,
    get state() { return state },
    session(id) { return Object.hasOwn(state.sessions, id) ? state.sessions[id] : undefined },
    change(fn) {
      return queue(async () => {
        if (!owned()) throw new StaleStoreError()
        const draft = structuredClone(state)
        const value = fn(draft)
        draft.writer = instanceId
        await write(draft)
        state = draft
        return value
      })
    },
    dispose() {
      if (closed) return
      closed = true
      if (runtime.stores.get(key) === instanceId) runtime.stores.delete(key)
    },
  }
}
