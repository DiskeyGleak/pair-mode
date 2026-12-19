import { boundedSet } from "./ledger.js"

const MAX_SEQ_SESSIONS = 256

export function createYieldManager(ctx) {
  const userWaiters = new Map()
  const userSeq = new Map()
  const bgControllers = new Set()

  function currentUserSeq(sessionID) {
    return userSeq.get(sessionID) ?? 0
  }

  function userQueued(event) {
    if (!event?.sessionID || event.item?.type !== "user") return
    boundedSet(userSeq, event.sessionID, currentUserSeq(event.sessionID) + 1, MAX_SEQ_SESSIONS)
    const waiters = userWaiters.get(event.sessionID)
    if (!waiters?.size) return
    userWaiters.delete(event.sessionID)
    for (const wake of waiters) wake()
  }

  function dispose() {
    for (const ctrl of bgControllers) ctrl.abort()
    bgControllers.clear()
    userWaiters.clear()
    userSeq.clear()
  }

  async function notifyBackground(rootID, description, payload) {
    if (!ctx.session.synthetic) return
    try {
      await ctx.session.synthetic({
        sessionID: rootID,
        text: `${description}\n${JSON.stringify(payload)}`,
        description,
        resume: true,
      })
    } catch {
      // Session may have been closed or removed while background work finished.
    }
  }

  async function awaitOrYield(rootID, toolSignal, bgController, workPromise, onYield, onBackgroundDone, startSeq) {
    let yielded = startSeq !== undefined && currentUserSeq(rootID) > startSeq
    let wakeUser
    const userPromise = yielded
      ? Promise.resolve({ __yieldedForUser: true })
      : new Promise((resolve) => {
          wakeUser = () => {
            yielded = true
            resolve({ __yieldedForUser: true })
          }
        })

    if (!yielded) {
      let set = userWaiters.get(rootID)
      if (!set) {
        set = new Set()
        userWaiters.set(rootID, set)
      }
      set.add(wakeUser)
    }

    const onToolAbort = () => {
      if (!yielded) bgController.abort()
    }
    if (!yielded) {
      if (toolSignal?.aborted) bgController.abort()
      else toolSignal?.addEventListener?.("abort", onToolAbort, { once: true })
    }

    bgControllers.add(bgController)
    const tracked = workPromise
      .then((value) => {
        bgControllers.delete(bgController)
        if (yielded && !bgController.signal.aborted && onBackgroundDone) {
          void onBackgroundDone(value, null)
        }
        return { __yieldedForUser: false, value }
      })
      .catch((error) => {
        bgControllers.delete(bgController)
        if (yielded) {
          if (!bgController.signal.aborted && onBackgroundDone) {
            void onBackgroundDone(null, error)
          }
          return { __yieldedForUser: true }
        }
        throw error
      })

    try {
      const outcome = yielded ? { __yieldedForUser: true } : await Promise.race([tracked, userPromise])
      if (outcome.__yieldedForUser) {
        toolSignal?.removeEventListener?.("abort", onToolAbort)
        return await onYield()
      }
      return outcome.value
    } finally {
      toolSignal?.removeEventListener?.("abort", onToolAbort)
      if (wakeUser) {
        const current = userWaiters.get(rootID)
        if (current) {
          current.delete(wakeUser)
          if (!current.size) userWaiters.delete(rootID)
        }
      }
    }
  }

  return { currentUserSeq, userQueued, notifyBackground, awaitOrYield, dispose }
}
