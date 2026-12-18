import { createHash } from "node:crypto"

const MAX_SESSIONS = 64
const MAX_READS_PER_SESSION = 128

export function resultText(result) {
  if (!result || result.content === undefined) return null
  if (typeof result.content === "string") return result.content
  if (Array.isArray(result.content) && result.content.length &&
    result.content.every((part) => part && part.type === "text" && typeof part.text === "string")) {
    return result.content.map((part) => part.text).join("\n")
  }
  return null
}

export function replaceResultText(result, text) {
  if (!result) return result
  if (typeof result.content === "string") return { ...result, content: text }
  if (Array.isArray(result.content)) return { ...result, content: [{ type: "text", text }] }
  return result
}

export function appendResultNote(result, note) {
  const text = resultText(result)
  if (text === null) return result
  return replaceResultText(result, `${text}\n${note}`)
}

export function capShellOutput(result, maxChars = 4500, head = 1200, tail = 2500) {
  const text = resultText(result)
  if (text === null || text.length <= maxChars) return result
  const omitted = text.length - head - tail
  const trimmed = `${text.slice(0, head)}\n\n... [Pair truncated ${omitted} chars of shell output; narrow your command if more is needed] ...\n\n${text.slice(-tail)}`
  return replaceResultText(result, trimmed)
}

function readKey(input) {
  const raw = input?.filePath ?? input?.file_path ?? input?.path
  if (typeof raw !== "string" || !raw.trim()) return null
  const normalized = raw.trim().replaceAll("\\", "/")
  return JSON.stringify([normalized, input?.offset ?? null, input?.limit ?? null])
}

export function dedupeReadResult(cache, sessionID, input, result, minChars = 2000) {
  const key = readKey(input)
  if (!key) return result
  const text = resultText(result)
  if (text === null || text.length < minChars) return result
  const hash = createHash("sha256").update(text).digest("hex")
  let sessionMap = cache.get(sessionID)
  if (!sessionMap) {
    if (cache.size >= MAX_SESSIONS) cache.delete(cache.keys().next().value)
    sessionMap = new Map()
    cache.set(sessionID, sessionMap)
  }
  if (sessionMap.get(key) === hash) {
    return replaceResultText(result, `[Pair] Unchanged since earlier read in this session (${text.length} chars omitted; refer to prior read output).`)
  }
  if (sessionMap.size >= MAX_READS_PER_SESSION) sessionMap.delete(sessionMap.keys().next().value)
  sessionMap.set(key, hash)
  return result
}
