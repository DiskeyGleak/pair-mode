import { createHash, randomUUID } from "node:crypto"
import { extractOutline } from "./symbols.js"
import { PairError } from "./policy.js"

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
  if (Array.isArray(result.content)) return { ...result, content: [{ ...result.content[0], type: "text", text }] }
  return result
}

export function appendResultNote(result, note) {
  const text = resultText(result)
  if (text === null) return result
  return replaceResultText(result, `${text}\n${note}`)
}

export function capShellOutput(result, maxChars = 4500, head = 1200, tail = 2500, { hint } = {}) {
  const text = resultText(result)
  if (text === null || text.length <= maxChars) return result
  const omitted = text.length - head - tail
  const advice = hint ?? "narrow your command if more is needed"
  const diag = diagnostics(text.slice(head, -tail))
  const trimmed = `${text.slice(0, head)}\n\n... [Pair truncated ${omitted} chars of shell output; ${advice}] ...\n${diag ? `${diag}\n` : ""}${text.slice(-tail)}`
  if (trimmed.length >= text.length) return result
  return replaceResultText(result, trimmed)
}

function diagnostics(middle) {
  const lines = middle.split(/\r?\n/).filter((line) =>
    /\b(?:traceback|fail(?:ed|ure|ures)?|fatal|warning|\w*exception|\w*error|panic|exit code|skipped|ran \d+ tests?)\b/i.test(line))
  if (!lines.length) return ""
  const samples = lines.length > 6 ? [...lines.slice(0, 3), ...lines.slice(-3)] : lines
  return `[Diagnostic excerpts from omitted section: ${samples.length}/${lines.length}]\n` +
    samples.map((line) => line.length > 240 ? line.slice(0, 239) + "…" : line).join("\n")
}

function sourcePreview(input, text) {
  if (input?.offset != null || input?.limit != null || text.length < 12000) return
  const file = input?.path ?? input?.filePath ?? input?.file_path
  if (!file || !/^Read file .+?, lines 1-\d+\r?\n1: /.test(text)) return
  // Index only the text actually returned by OpenCode. A truncated read must
  // never masquerade as an index of the rest of the file.
  const numbered = text.split(/\r?\n/).slice(1)
  const source = []
  for (const line of numbered) {
    const prefix = `${source.length + 1}: `
    if (!line.startsWith(prefix)) break
    source.push(line.slice(prefix.length))
  }
  const index = extractOutline(file, source.join("\n"))
  if (!index) return
  return `${text.slice(0, 950)}\n…\n[Returned lines only; use pair_outline for the file index and read(offset, limit) for exact code]\n${index}\n…\n${text.slice(-650)}`
}

function leadPreview(tool, input, text, metadata) {
  if (tool === "read") return sourcePreview(input, text)
  if (tool === "shell") {
    // Drop only individual verbose unittest success lines. Retain the native
    // summary, warnings and skips. Never infer success from the last line.
    const exit = metadata?.exit
    let body = text
    if (exit === 0 && text.length > 1200 && /Ran \d+ tests? in [\d.]+s/.test(text) && /^OK\b/m.test(text)) {
      let count = 0
      const reduced = text.replace(/^test_\S+ [^\r\n]*\.\.\. ok\r?\n/gm, () => { count++; return "" })
      if (count) body = `[${count} passing test lines omitted]\n${reduced}`
    }
    if (body.length > 4500) body = capShellOutput({ content: body }, 4500, 1200, 2500, { hint: "expand with pair_output" }).content
    if (body !== text) return `${Number.isInteger(exit) ? `Exit code: ${exit}\n` : ""}${body}`
  }
  if ((tool === "grep" || tool === "glob") && text.length > 4000) {
    return `${text.slice(0, 1550)}\n… [middle omitted; refine the search or expand the result] …\n${text.slice(-850)}`
  }
}

// Keep only previously authorized plain text, local to this plugin instance.
// The handle is scoped to the originating Lead session, never a filesystem path.
export function outputCache({ capacity = 4_000_000, entries = 96 } = {}) {
  const saved = new Map()
  let size = 0
  function remove(id) {
    size -= saved.get(id).text.length
    saved.delete(id)
  }
  return {
    clear(sessionID) {
      for (const [id, entry] of saved) if (sessionID === entry.sessionID) remove(id)
    },
    compact({ sessionID, tool, input, result }) {
      if (Array.isArray(result?.content) && result.content.length !== 1) return result
      const text = resultText(result)
      if (!text || text.length > capacity || entries < 1) return result
      const preview = leadPreview(tool, input, text, result.metadata)
      if (!preview || preview.length + 350 >= text.length) return result
      while (saved.size >= entries || size + text.length > capacity) remove(saved.keys().next().value)
      const id = randomUUID()
      saved.set(id, { sessionID, text })
      size += text.length
      const note = result.metadata?.truncated ? " OpenCode also truncated the original." : ""
      return replaceResultText(result, `[Pair preview: ${tool}, ${text.length} chars.${note} Expand: pair_output(id="${id}")]\n${preview}`)
    },
    expand(sessionID, { id, offset = 0, limit = 12000 }) {
      const entry = saved.get(id)
      if (!entry || entry.sessionID !== sessionID) throw new PairError("Output unavailable or expired. Use a focused read or check the original log.")
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= entry.text.length ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 16000) throw new PairError("Invalid output offset or limit.")
      let end = Math.min(offset + limit, entry.text.length)
      if (end < entry.text.length && /[\uD800-\uDBFF]/.test(entry.text[end - 1])) end++
      const next = end < entry.text.length ? `; continue with offset=${end}` : "; end"
      return `[Pair original ${id}, offset=${offset}${next}]\n${entry.text.slice(offset, end)}`
    },
  }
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
  if (!sessionMap.has(key) && sessionMap.size >= MAX_READS_PER_SESSION) sessionMap.delete(sessionMap.keys().next().value)
  sessionMap.set(key, hash)
  return result
}
