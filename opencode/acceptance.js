import { projectContextRelPath } from "./policy.js"

const docOnlyExt = /\.(?:md|mdx|txt|rst|json|toml|ya?ml|ini|cfg|conf|env\.example|gitignore|gitattributes|editorconfig|csv)$/i

export function isDocOnlyChange(files) {
  return files.length > 0 && files.every((item) => {
    const name = typeof item === "string" ? item : item?.file
    return typeof name === "string" && (docOnlyExt.test(name) || name === projectContextRelPath)
  })
}

export function hasActualChange(receipt) {
  const files = receipt.changes?.files
  if (!Array.isArray(files) || !files.length) return false
  return files.some((f) => f.unavailable || f.created || f.deleted || (f.added ?? 0) > 0 || (f.removed ?? 0) > 0)
}

export function passedChecks(results = []) {
  return results.filter((item) => item && !item.skipped && item.code === 0 && !item.error)
}

export function hasPassedCheck(results = [], name) {
  return passedChecks(results).some((item) => item.name === name)
}

export function hasBehavioralCheck(receipt) {
  if (receipt.verification !== "verified") return false
  return passedChecks(receipt.results).some((item) => item.name !== "python-syntax")
}

export function evaluateQuickAcceptance({ receipt, file, requiredCheck }) {
  const reasons = []
  if (typeof requiredCheck !== "string" || !requiredCheck || requiredCheck === "python-syntax") {
    reasons.push("no-trusted-check")
  }
  if (receipt.status !== "review") reasons.push(`status-${receipt.status}`)
  if (receipt.verification !== "verified") reasons.push(`verification-${receipt.verification}`)
  if (receipt.attempts !== 1) reasons.push("not-first-attempt")
  if (receipt.blocker) reasons.push("blocked")
  if (receipt.peer) reasons.push("peer-review-present")
  if (requiredCheck && !hasPassedCheck(receipt.results, requiredCheck)) {
    reasons.push("required-check-not-passed")
  }
  const delta = receipt.changes
  const entry = delta?.files?.length === 1 ? delta.files[0] : null
  if (!entry || entry.file !== file) reasons.push("scope-mismatch")
  else if (entry.created || entry.deleted || entry.unavailable) reasons.push("non-inline-edit")
  else if ((entry.added ?? 0) + (entry.removed ?? 0) > 12) reasons.push("diff-too-large")
  if (delta?.truncated || delta?.diff?.includes("/dev/null")) reasons.push("partial-or-new-diff")

  if (reasons.length) return { eligible: false, reasons, evidence: "" }
  const passedNames = passedChecks(receipt.results).map((item) => item.name)
  return {
    eligible: true,
    reasons: [],
    evidence: `Automatic quick acceptance: ${file}, +${entry.added} -${entry.removed}; passed ${passedNames.join(", ")}.`,
  }
}

export function evaluateBatchAcceptance({ receipt, autoAccept }) {
  const checksOk = !receipt.checks.length || receipt.verification === "verified"
  const peerOk = !receipt.peer || receipt.peer === "pass"
  const changed = hasActualChange(receipt)
  const behavioral = hasBehavioralCheck(receipt)
  const docOnly = isDocOnlyChange(receipt.changes?.files ?? [])

  if (!autoAccept) {
    return {
      eligible: false,
      ready: checksOk && peerOk && changed,
      reason: null,
      evidence: "",
    }
  }

  if (changed && checksOk && peerOk && (behavioral || receipt.peer === "pass" || docOnly)) {
    const passedNames = passedChecks(receipt.results).map((item) => item.name)
    const checkSummary = behavioral
      ? `passed ${passedNames.join(", ")}`
      : docOnly ? "docs/config-only diff" : "independent review passed"
    const peerSummary = receipt.peer === "pass" && behavioral ? "; independent review passed" : ""
    const deltaSummary = receipt.changes?.files?.length
      ? receipt.changes.files.map((f) => f.unavailable ? f.file : `${f.file}(+${f.added}/-${f.removed})`).join(", ")
      : receipt.files.join(", ")
    return {
      eligible: true,
      ready: true,
      reason: null,
      evidence: `Batch auto-accept: ${deltaSummary}; ${checkSummary}${peerSummary}.`,
    }
  }

  const reason = !changed
    ? "worker produced no file changes"
    : !checksOk
      ? `checks ${receipt.verification}`
      : !peerOk
        ? `independent review ${receipt.peer}`
        : "no behavioral check or independent review passed (syntax-only / unverified)"
  return { eligible: false, ready: false, reason, evidence: "" }
}
