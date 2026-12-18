import { open } from "node:fs/promises"
import { extname } from "node:path"
import { fileScope } from "./policy.js"

const MIN_BYTES = 8 * 1024
const MAX_BYTES = 256 * 1024
const MAX_SYMBOLS_PER_FILE = 35
const MAX_TOTAL_CHARS = 2500

const patterns = {
  python: [
    /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*\s*\([^)]*\)(?:\s*->\s*[^:]+)?)\s*:/,
    /^(\s*)class\s+([A-Za-z_]\w*(?:\([^)]*\))?)\s*:/,
  ],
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

export function extractOutline(file, text) {
  const lang = languageFor(file)
  if (!lang) return null
  const matchers = patterns[lang]
  const lines = text.split(/\r?\n/)
  const all = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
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
  let selected = all
  if (all.length > MAX_SYMBOLS_PER_FILE) {
    const primary = all.filter((item) => item.priority)
    const secondary = all.filter((item) => !item.priority)
    selected = [...primary.slice(0, MAX_SYMBOLS_PER_FILE), ...secondary.slice(0, Math.max(0, MAX_SYMBOLS_PER_FILE - primary.length))]
      .sort((a, b) => a.line - b.line)
  }
  return `${file} (${lines.length} lines):\n${selected.map((item) => item.text).join("\n")}`
}

export async function symbolMap(directory, files, { minimum = MIN_BYTES } = {}) {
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
      const outline = extractOutline(file, text)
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
