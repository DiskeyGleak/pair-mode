import { createHash } from "node:crypto"
import { boundedSet, ledgerKey, sameDirectory, workspaceKey } from "./ledger.js"

const legacyGlobalIndexKey = "sessions-index-v2"
const legacyContextKeyFor = (hash) => `context-v1:${hash}`

export const workspaceTag = (directory) => createHash("sha256").update(workspaceKey(directory), "utf8").digest("hex").slice(0, 16)
export const sessionsIndexKeyFor = (directory) => `sessions-index-v2:${workspaceTag(directory)}`
export const sessionKeyFor = (rootID) => `session-v1:${rootID}`
export const contextKeyFor = (directory, hash) => `context-v1:${workspaceTag(directory)}:${hash}`

const MAX_CONTEXT_CACHE = 64
const hashText = (text) => createHash("sha256").update(text, "utf8").digest("hex")

function isLegacyLedger(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0
}

function belongsToWorkspace(root, directory, { allowUndirected = false } = {}) {
  if (!root || typeof root !== "object") return false
  if (typeof root.directory === "string" && root.directory) {
    return sameDirectory(root.directory, directory)
  }
  const taskDirs = (root.tasks ?? []).map((task) => task?.directory).filter((dir) => typeof dir === "string" && dir)
  if (taskDirs.length) return taskDirs.some((dir) => sameDirectory(dir, directory))
  return allowUndirected
}

export function createLedgerStore(ctx, rt) {
  const directory = ctx.location.directory
  const indexKey = sessionsIndexKeyFor(directory)
  const ctxKey = (hash) => contextKeyFor(directory, hash)

  let cache = null // { [rootID]: rootRecord }
  let index = null // { version: 2, roots: string[], contextHashes: string[] }
  let localEpoch = -1
  let loading = null
  const contextCache = new Map() // hash -> string

  async function writeContextBlob(text) {
    if (!text) return null
    const hash = hashText(text)
    if (!contextCache.has(hash)) {
      const key = ctxKey(hash)
      const existing = await ctx.storage.get(key)
      if (existing !== text) {
        await ctx.storage.set(key, text)
      }
      boundedSet(contextCache, hash, text, MAX_CONTEXT_CACHE)
    }
    return hash
  }

  async function extractInlineContexts(root, extraHashes) {
    if (!Array.isArray(root?.tasks)) return
    for (const task of root.tasks) {
      if (typeof task.projectContext === "string" && task.projectContext) {
        const hash = await writeContextBlob(task.projectContext)
        task.projectContextHash = hash
        extraHashes.add(hash)
      }
      if (Object.hasOwn(task, "projectContext")) delete task.projectContext
      if (task.projectContextHash) extraHashes.add(task.projectContextHash)
    }
  }

  async function removeStorageKey(key) {
    if (typeof ctx.storage.remove === "function") await ctx.storage.remove(key)
    else if (typeof ctx.storage.delete === "function") await ctx.storage.delete(key)
    else await ctx.storage.set(key, {})
  }

  function referencedHashes(ledger) {
    const used = new Set()
    for (const root of Object.values(ledger)) {
      for (const task of root?.tasks ?? []) {
        if (task.projectContextHash) used.add(task.projectContextHash)
      }
    }
    return used
  }

  async function scanOrphanedSessions(loaded) {
    if (typeof ctx.storage.scan !== "function") return false
    let adopted = false
    let after
    for (let page = 0; page < 32; page++) {
      const res = await ctx.storage.scan({ prefix: "session-v1:", ...(after ? { after } : {}), limit: 100 })
      for (const entry of res?.entries ?? []) {
        if (!entry?.key?.startsWith("session-v1:")) continue
        const rootID = entry.key.slice("session-v1:".length)
        if (!rootID || loaded[rootID]) continue
        if (belongsToWorkspace(entry.value, directory, { allowUndirected: false })) {
          loaded[rootID] = entry.value
          adopted = true
        }
      }
      if (!res?.next || res.next === after) break
      after = res.next
    }
    return adopted
  }

  async function loadFresh() {
    const epochBefore = rt.ws.storageEpoch
    const isCold = localEpoch === -1
    const [storedIndex, legacyGlobalIndex, legacy] = await Promise.all([
      ctx.storage.get(indexKey),
      isCold ? ctx.storage.get(legacyGlobalIndexKey) : null,
      isCold ? ctx.storage.get(ledgerKey) : null,
    ])

    const rootsList = Array.isArray(storedIndex?.roots) ? [...new Set(storedIndex.roots)] : []
    const storedHashes = new Set(Array.isArray(storedIndex?.contextHashes) ? storedIndex.contextHashes : [])
    const loaded = {}
    let indexDirty = false

    if (rootsList.length) {
      const records = await Promise.all(rootsList.map((id) => ctx.storage.get(sessionKeyFor(id))))
      for (let i = 0; i < rootsList.length; i++) {
        if (records[i] && typeof records[i] === "object") loaded[rootsList[i]] = records[i]
      }
    }

    // Adopt any roots belonging to this workspace from the previous un-namespaced global v2 index.
    if (Array.isArray(legacyGlobalIndex?.roots) && legacyGlobalIndex.roots.length) {
      const candidates = legacyGlobalIndex.roots.filter((id) => id && !loaded[id])
      if (candidates.length) {
        const records = await Promise.all(candidates.map((id) => ctx.storage.get(sessionKeyFor(id))))
        for (let i = 0; i < candidates.length; i++) {
          const rec = records[i]
          if (rec && belongsToWorkspace(rec, directory, { allowUndirected: false })) {
            loaded[candidates[i]] = rec
            indexDirty = true
          }
        }
      }
    }

    // Recover orphaned per-session records via ctx.storage.scan() when available.
    if (isCold && await scanOrphanedSessions(loaded)) {
      indexDirty = true
    }

    // Migrate legacy monolithic sessions-v1 entries belonging to this workspace.
    if (isLegacyLedger(legacy)) {
      const remaining = {}
      let migratedAny = false
      for (const [rootID, rawRoot] of Object.entries(legacy)) {
        if (!belongsToWorkspace(rawRoot, directory, { allowUndirected: true })) {
          remaining[rootID] = rawRoot
          continue
        }
        const root = structuredClone(rawRoot)
        root.directory = directory
        await extractInlineContexts(root, storedHashes)
        loaded[rootID] = root
        await ctx.storage.set(sessionKeyFor(rootID), root)
        migratedAny = true
        indexDirty = true
      }
      if (migratedAny) {
        if (Object.keys(remaining).length) await ctx.storage.set(ledgerKey, remaining)
        else await removeStorageKey(ledgerKey)
      }
    }

    const nextRoots = Object.keys(loaded)
    const nextHashes = [...new Set([...storedHashes, ...referencedHashes(loaded)])]
    const nextIndex = { version: 2, roots: nextRoots, contextHashes: nextHashes }
    if (indexDirty) {
      await ctx.storage.set(indexKey, nextIndex)
      rt.ws.storageEpoch++
      localEpoch = rt.ws.storageEpoch
    } else {
      localEpoch = epochBefore
    }

    cache = loaded
    index = nextIndex
    return cache
  }

  async function ensureLoaded() {
    if (cache && localEpoch === rt.ws.storageEpoch) return cache
    if (!loading) {
      loading = loadFresh().finally(() => { loading = null })
    }
    return loading
  }

  // Fast read-only view from the in-memory cache (zero storage I/O after cold load).
  async function read() {
    return ensureLoaded()
  }

  // Cloned full ledger snapshot for external callers (e.g. pair.state() and tests).
  async function snapshotState() {
    return structuredClone(await ensureLoaded())
  }

  async function putContext(text) {
    if (!text) return null
    return writeContextBlob(text)
  }

  async function taskContext(task) {
    if (!task) return ""
    if (typeof task.projectContext === "string" && task.projectContext) return task.projectContext
    const hash = task.projectContextHash
    if (!hash) return ""
    if (contextCache.has(hash)) return contextCache.get(hash)
    const stored = (await ctx.storage.get(ctxKey(hash))) ?? (await ctx.storage.get(legacyContextKeyFor(hash)))
    if (typeof stored === "string" && stored) {
      boundedSet(contextCache, hash, stored, MAX_CONTEXT_CACHE)
      return stored
    }
    return ""
  }

  // Serialized copy-on-write mutation: clones ONLY the root(s) being modified,
  // writes ONLY the touched per-session shard(s), and updates ONLY this
  // workspace's index and context blobs.
  async function mutate(fn, hintRootIDs) {
    return rt.serial(async () => {
      const current = await ensureLoaded()
      const working = { ...current }
      const cloned = new Set()
      const touched = new Set()

      const cloneRoot = (rootID) => {
        if (!rootID || cloned.has(rootID)) return
        if (working[rootID]) working[rootID] = structuredClone(working[rootID])
        cloned.add(rootID)
      }
      if (typeof hintRootIDs === "string") cloneRoot(hintRootIDs)
      else if (Array.isArray(hintRootIDs)) for (const id of hintRootIDs) cloneRoot(id)

      const touch = (rootID) => { if (rootID) touched.add(rootID) }
      const draft = (rootID) => {
        if (!rootID) return undefined
        cloneRoot(rootID)
        touched.add(rootID)
        return working[rootID]
      }

      const result = await fn(working, touch, draft)
      if (!touched.size) return result

      const dirtyRoots = [...touched]
      const knownHashes = new Set(index?.contextHashes ?? [])
      for (const rootID of dirtyRoots) {
        const root = working[rootID]
        if (!root) continue
        root.directory = directory
        await extractInlineContexts(root, knownHashes)
        await ctx.storage.set(sessionKeyFor(rootID), root)
      }

      const nextRoots = Object.keys(working)
      const usedHashes = referencedHashes(working)
      const orphaned = [...knownHashes].filter((hash) => !usedHashes.has(hash))
      for (const hash of orphaned) {
        contextCache.delete(hash)
        await removeStorageKey(ctxKey(hash))
      }

      const nextHashes = [...usedHashes]
      const prevRoots = index?.roots ?? []
      const prevHashes = index?.contextHashes ?? []
      const indexChanged = !index ||
        prevRoots.length !== nextRoots.length || prevRoots.some((id, i) => id !== nextRoots[i]) ||
        prevHashes.length !== nextHashes.length || prevHashes.some((h, i) => h !== nextHashes[i])

      if (indexChanged) {
        const nextIndex = { version: 2, roots: nextRoots, contextHashes: nextHashes }
        await ctx.storage.set(indexKey, nextIndex)
        index = nextIndex
      }

      cache = working
      rt.ws.storageEpoch++
      localEpoch = rt.ws.storageEpoch
      return result
    })
  }

  return { read, snapshotState, putContext, taskContext, mutate }
}
