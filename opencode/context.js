// Session.context in OpenCode 2.6 returns active messages, not the experimental
// context/usage object. Message storage includes data never sent to the model.
export function lastInputUsage(info) {
  const valid = (n) => Number.isSafeInteger(n) && n >= 0
  const usage = (input, read, write) => {
    const r = read ?? 0
    const w = write ?? 0
    if (![input, r, w].every(valid)) return undefined
    const tokens = input + r + w
    return tokens > 0 && valid(tokens) ? tokens : undefined
  }
  if (!Array.isArray(info)) {
    const last = info?.cache?.last
    const tokens = usage(info?.window?.measured) ?? usage(last?.input, last?.cacheRead, last?.cacheWrite)
    return tokens ? { tokens, step: info?.throughSeq } : undefined
  }
  for (let i = info.length - 1; i >= 0; i--) {
    const m = info[i]
    // The compaction request itself measured the previous context.
    if (m.type === "compaction" && m.status !== "failed" && m.status !== "cancelled") break
    if (m.type !== "assistant" || m.error || m.finish === "error") continue
    const tokens = usage(m.tokens?.input, m.tokens?.cache?.read, m.tokens?.cache?.write)
    if (tokens) return { tokens, step: m.id ?? m.time?.created }
  }
  return undefined
}
