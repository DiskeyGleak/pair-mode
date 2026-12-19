import { open } from "node:fs/promises"
import { extname } from "node:path"
import { fileScope } from "./policy.js"

const MIN_BYTES = 8 * 1024
const MAX_BYTES = 256 * 1024
const MAX_SYMBOLS_PER_FILE = 35
const MAX_TOTAL_CHARS = 2500

const patterns = {
  js: [
    /^(\s*)(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*\s*\([^)]*\))/,
    /^(\s*)(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*(?:\s+extends\s+[A-Za-z_$.][\w$.]*)?)/,
    /^(\s*)(?:export\s+)?(?:interface|type)\s+([A-Za-z_$][\w$]*)/,
    /^(\s*)(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/,
  ],
  go: [
    /^()func\s+((?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\([^)]*\)[^{]*)/,
    /^()type\s+([A-Za-z_]\w*\s+(?:struct|interface))/,
  ],
  rust: [
    /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*\s*(?:<[^>]*>)?\s*\([^)]*\))/,
    /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/,
    /^(\s*)impl(?:<[^>]*>)?\s+([^{]+)/,
  ],
}

function languageFor(file) {
  const ext = extname(file).toLowerCase()
  if (ext === ".py") return "python"
  if ([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"].includes(ext)) return "js"
  if (ext === ".go") return "go"
  if (ext === ".rs") return "rust"
  return null
}

// Find the end of a Python declaration without importing or executing it.
// Annotations, defaults and strings can contain ":" and nested parentheses.
function pythonHeader(lines, start, offset) {
  let depth = 0, quote = "", header = ""
  for (let i = start; i < Math.min(start + 48, lines.length); i++) {
    const line = lines[i]
    for (let j = i === start ? offset : 0; j < line.length; j++) {
      const ch = line[j]
      if (quote) {
        if (ch === "\\") { header += line.slice(j, j + 2); j++; continue }
        if (quote.length === 3 ? line.startsWith(quote, j) : ch === quote) {
          header += quote
          j += quote.length - 1
          quote = ""
          continue
        }
      } else if (ch === "#") break
      else if (ch === "'" || ch === '"') {
        if (line.startsWith(ch.repeat(3), j)) {
          quote = ch.repeat(3)
          header += quote
          j += 2
          continue
        }
        quote = ch
      } else if ("([{".includes(ch)) depth++
      else if (")]}".includes(ch)) depth--
      else if (ch === ":" && depth === 0) return { text: header.trim(), endLine: i }
      header += ch
      if (header.length > 2000) return null
    }
    if (quote.length === 1 || (!depth && !quote)) return null
    header += " "
  }
  return null
}

// Track triple-quoted string literals so unindented docstring lines inside a
// Python class body never reset the owning class scope.
function updateTripleQuote(line, state) {
  let triple = state
  let single = ""
  for (let j = 0; j < line.length; j++) {
    const ch = line[j]
    if (triple) {
      if (ch === "\\") { j++; continue }
      if (line.startsWith(triple, j)) { triple = ""; j += 2 }
      continue
    }
    if (single) {
      if (ch === "\\") { j++; continue }
      if (ch === single) single = ""
      continue
    }
    if (ch === "#") break
    if (ch === "'" || ch === '"') {
      if (line.startsWith(ch.repeat(3), j)) { triple = ch.repeat(3); j += 2 }
      else single = ch
    }
  }
  return triple
}

export function extractOutline(file, text, query = "") {
  const lang = languageFor(file)
  if (!lang) return null
  const matchers = patterns[lang]
  const lines = text.split(/\r?\n/)
  const all = []
  let owner = ""
  let memberIndent = 0
  let inTriple = ""
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (lang === "python") {
      if (inTriple) {
        inTriple = updateTripleQuote(line, inTriple)
        continue
      }
      if (/^[^\s#]/.test(line)) {
        owner = ""
        memberIndent = 0
      }
      if (owner && !memberIndent && /^\s+[^#\s]/.test(line)) memberIndent = line.search(/\S/)
      const match = /^([ \t]*)(class|(?:async\s+)?def)\s+([A-Za-z_]\w*)/.exec(line)
      if (!match || (match[1] && (!owner || match[1].length !== memberIndent))) {
        inTriple = updateTripleQuote(line, inTriple)
        continue
      }
      const [, indent, kind, name] = match
      const parsed = pythonHeader(lines, i, match[0].length - name.length)
      const sig = parsed?.text.replace(/\s+/g, " ") ?? `${name}(…)`
      const label = indent ? `${owner}.` : kind === "class" ? "class " : ""
      const priority = !name.startsWith("_") || name === "__init__"
      const width = priority ? 360 : 110
      all.push({ line: i + 1, text: `L${i + 1}: ${label}${sig.length > width ? sig.slice(0, width - 1) + "…" : sig}`, priority })
      if (!indent && kind === "class") {
        owner = name
        memberIndent = 0
      }
      if (parsed && parsed.endLine > i) i = parsed.endLine
      continue
    }
    for (const regex of matchers) {
      const match = regex.exec(line)
      if (!match) continue
      const indent = match[1].length
      if (indent > 4) break
      const prefix = indent > 0 ? "  " : ""
      const sig = match[2].trim().replace(/\s+/g, " ").slice(0, 90)
      const isPrivate = /^_/.test(sig) && !/^\s*class\s+/.test(line)
      all.push({ line: i + 1, text: `${prefix}L${i + 1}: ${sig}`, priority: !isPrivate })
      break
    }
  }
  if (!all.length) return null
  const matches = query ? all.filter((item) => item.text.toLowerCase().includes(query.toLowerCase())) : all
  const selected = []
  let space = MAX_TOTAL_CHARS - file.length - 120
  for (const item of [...matches.filter((m) => m.priority), ...matches.filter((m) => !m.priority)]) {
    if (selected.length >= MAX_SYMBOLS_PER_FILE) break
    if (item.text.length + 1 > space) continue
    selected.push(item)
    space -= item.text.length + 1
  }
  selected.sort((a, b) => a.line - b.line)
  const detail = selected.length < matches.length ? "; narrow with query or grep" : ""
  return `${file} (${lines.length} lines; ${selected.length}/${matches.length} detected${detail}):\n${selected.map((item) => item.text).join("\n")}`
}

export async function symbolMap(directory, files, { minimum = MIN_BYTES, query = "" } = {}) {
  if (!files?.length) return ""
  const sections = []
  let total = 0
  for (const file of files) {
    if (!languageFor(file)) continue
    let handle
    try {
      const [path] = fileScope(directory, [file])
      handle = await open(path, "r")
      const { size } = await handle.stat()
      if (size < minimum || size > MAX_BYTES) continue
      const buffer = Buffer.alloc(size)
      const { bytesRead } = await handle.read(buffer)
      if (bytesRead !== size || buffer.includes(0)) continue
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer)
      const outline = extractOutline(file, text, query)
      if (!outline) continue
      if (total + outline.length > MAX_TOTAL_CHARS) {
        const remaining = MAX_TOTAL_CHARS - total
        if (remaining > 120) sections.push(`${outline.slice(0, remaining - 4)}\n...`)
        break
      }
      sections.push(outline)
      total += outline.length + 2
    } catch { /* ignore unreadable or non-UTF8 files */ }
    finally { await handle?.close() }
  }
  return sections.join("\n\n")
}
