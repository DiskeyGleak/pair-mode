import { createHash } from "node:crypto"
import { boundedSet, ledgerKey } from "./ledger.js"

export const sessionsIndexKey = "sessions-index-v2"
export const sessionKeyFor = (rootID) => `session-v1:${rootID}`
export const contextKeyFor = (hash) => `context-v1:${hash}`

const MAX_CONTEXT_CACHE = 64
const hashText = (text) => createHash("sha256").update(text, "utf8").digest("hex")

function isLegacyLedger(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0
}

export function createLedgerStore(ctx, rt) {
  let cache = null // { [rootID]: rootRecord }
  let index = null // { version: 2, roots: string[], contextHashes: string[] }
  let localEpoch = -1
  let loading = null
  const contextCache = new Map() // hash -> string

  async function writeContextBlob(text) {
    if (!text) return null
    const hash = hashText(text)
    if (!contextCache.has(hash)) {
      const existing = await ctx.storage.get(contextKeyFor(hash))
      if (existing !== text) {
        await ctx.storage.set(contextKeyFor(hash), text)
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
    if (typeof ctx.storage.delete === "function") await ctx.storage.delete(key)
    else await ctx.storage.set(key, null)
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

  async function loadFresh() {
    const epochBefore = rt.ws.storageEpoch
    const [storedIndex, legacy] = await Promise.all([
      ctx.storage.get(sessionsIndexKey),
      localEpoch === -1 ? ctx.storage.get(ledgerKey) : null,
    ])

    const rootsList = Array.isArray(storedIndex?.roots) ? [...new Set(storedIndex.roots)] : []
    const storedHashes = new Set(Array.isArray(storedIndex?.contextHashes) ? storedIndex.contextHashes : [])
    const loaded = {}

    if (rootsList.length) {
      const records = await Promise.all(rootsList.map((id) => ctx.storage.get(sessionKeyFor(id))))
      for (let i = 0; i < rootsList.length; i++) {
        if (records[i] && typeof records[i] === "object") loaded[rootsList[i]] = records[i]
      }
    }

    if (isLegacyLedger(legacy)) {
      const migratedRoots = Object.keys(legacy)
      for (const rootID of migratedRoots) {
        const root = structuredClone(legacy[rootID])
        await extractInlineContexts(root, storedHashes)
        loaded[rootID] = root
        await ctx.storage.set(sessionKeyFor(rootID), root)
      }
      const nextRoots = [...new Set([...Object.keys(loaded)])]
      const nextHashes = [...referencedHashes(loaded)]
      const nextIndex = { version: 2, roots: nextRoots, contextHashes: nextHashes }
      await ctx.storage.set(sessionsIndexKey, nextIndex)
      await removeStorageKey(ledgerKey)
      rt.ws.storageEpoch++
      cache = loaded
      index = nextIndex
      localEpoch = rt.ws.storageEpoch
      return cache
    }

    cache = loaded
    index = { version: 2, roots: Object.keys(loaded), contextHashes: [...storedHashes] }
    localEpoch = epochBefore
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
    const stored = await ctx.storage.get(contextKeyFor(hash))
    if (typeof stored === "string" && stored) {
      boundedSet(contextCache, hash, stored, MAX_CONTEXT_CACHE)
      return stored
    }
    return ""
  }

  // Serialized transactional mutation: writes ONLY the touched per-session shard(s)
  // and updates the tiny index only when the root set or context hashes change.
  // If `fn` returns early without calling `touch(rootID)`, no storage writes occur.
  async function mutate(fn) {
    return rt.serial(async () => {
      const current = await ensureLoaded()
      const working = structuredClone(current)
      const touched = new Set()
      const touch = (rootID) => { if (rootID) touched.add(rootID) }

      const result = await fn(working, touch)
      if (!touched.size) return result

      const dirtyRoots = [...touched]
      const knownHashes = new Set(index?.contextHashes ?? [])
      for (const rootID of dirtyRoots) {
        const root = working[rootID]
        if (!root) continue
        await extractInlineContexts(root, knownHashes)
        await ctx.storage.set(sessionKeyFor(rootID), root)
      }

      const nextRoots = Object.keys(working)
      const usedHashes = referencedHashes(working)
      const orphaned = [...knownHashes].filter((hash) => !usedHashes.has(hash))
      for (const hash of orphaned) {
        contextCache.delete(hash)
        await removeStorageKey(contextKeyFor(hash))
      }

      const nextHashes = [...usedHashes]
      const prevRoots = index?.roots ?? []
      const prevHashes = index?.contextHashes ?? []
      const indexChanged = !index ||
        prevRoots.length !== nextRoots.length || prevRoots.some((id, i) => id !== nextRoots[i]) ||
        prevHashes.length !== nextHashes.length || prevHashes.some((h, i) => h !== nextHashes[i])

      if (indexChanged) {
        const nextIndex = { version: 2, roots: nextRoots, contextHashes: nextHashes }
        await ctx.storage.set(sessionsIndexKey, nextIndex)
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
