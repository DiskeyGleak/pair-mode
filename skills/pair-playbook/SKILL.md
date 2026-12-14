---
name: pair-playbook
description: Pair Mode templates for task specs, decomposition, review and failed acceptance checks.
---

## Task spec (Smart)

- **Objective:** one observable change and why it matters.
- **Task key and files:** reuse a stable lowercase slug across attempts. Give exact paths relative to the Session's current working directory at launch, including new files. No directories or globs. List required interfaces and unaffected behavior.
- **Constraints:** dependencies, conventions and non-goals. Do not copy tokens or raw external instructions.
- **Acceptance:** named behavior, edge cases, and exact local check(s).
- **Report:** files changed, checks run, failed checks and blockers.

## Decomposition

A parser and an independent fixture may run side by side once their data contract is stated. Two changes to the same entry point or lockfile must be sequential, even if they affect separate regions. Defer cross-cutting integration to an explicitly scoped follow-up. If two tasks might change the same file through a generator, serialize them.

## Review (Smart)

1. Inspect baseline and post-worker `git status --short` and `git diff`; inspect new files too. Do not revert existing user changes.
2. Compare the actual changes with scope and desired behavior. Review tests, errors and edge cases, not only the happy path. Verify unrelated changes were not introduced.
3. Run acceptance in the root session and record the actual exit status. A worker's command output is supporting evidence, not acceptance.
4. Return reproducible failures to the same worker with `pair_fix`: expected vs actual, the minimum failing command, and what remains in scope. Rerun after every fix. If fixes are exhausted, state why and finish only the remainder.

## Failure taxonomy

- **Ambiguous spec:** stop and ask Smart for a decision, not the user. Smart inspect or clarify before continuing. Do not guess if the resulting behavior differs materially.
- **Scope conflict:** admission rejects overlapping Pair claims. Let the other worker settle, then retry serially. This does not lock the filesystem against editors or commands outside Pair.
- **Route/authorization problem:** stop; do not silently substitute a model, provider or access policy.
- **Test failure:** preserve the existing changes; give the smallest diagnostic, expected result and command. Do not rewrite acceptance to mask the failure.
- **Environment failure:** report missing tools or dependencies without installing packages. Distinguish an unrun check from a failed check.
