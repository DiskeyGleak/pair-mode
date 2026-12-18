# Pair Mode for OpenCode V2

Pair Mode is an opt-in workflow for changes with a clear contract. A Lead plans, delegates scoped changes, inspects the actual diff, runs checks, and records acceptance. A Worker implements a brief in a native child session using its own provider, model, and variant.

## Load and use

Add the **`opencode` subdirectory of Pair Mode** to `plugins` in OpenCode's `opencode.json(c)`. Use the global config for the Desktop composer control, or project config for a server-only installation in one workspace.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "C:/path/to/pair-mode/opencode" }
  ]
}
```

In Desktop, open **Pair settings** from the command palette or the **Pair off** composer pill. Select the Lead and Worker models and their variants. These are models exposed by OpenCode; DeepSeek Harness provider IDs are not carried over. Settings edited in Desktop apply to the location where the settings page was opened.

In the terminal or when using the server without the Desktop contribution, set the routes in the plugin entry's `options`. Use the exact IDs shown by OpenCode, with `#variant` only if the model offers it. For example:

```jsonc
{
  "package": "C:/path/to/pair-mode/opencode",
  "options": {
    "lead": "openai/gpt-6.3-astra#high",
    "worker": "deepseek/deepseek-flash#max",
    "reviewer": "deepseek/deepseek-flash#max",
    "defaultReview": "lead",
    "maxParallel": 3,
    "maxAttempts": 8,
    "maxFixes": 2,
    "checks": {
      "unit": ["node", "--test", "tests/pagination.test.js"]
    }
  }
}
```

Desktop saves settings per location (using the native Psychoscript `gui/plugin.toml` UI for OpenCode 2.6+). Worker model and variant selectors save immediately. New tasks and reviewers use that selection without toggling Pair. A running attempt keeps its model; a later repair can switch effort on the same model. Changing provider or model requires a fresh task instead of continuing the old child. The composer distinguishes the next worker from actual task routes. Other settings use Save: limits apply to the next delegation, while Lead, default review, and notes are pinned until reactivation. `leadNote` and `workerNote` accept up to 400 characters each. Use the composer pill or `/pair on` in a root session and `/pair off` to exit. On exit, the previous model is restored if available and the session is still on the pinned Lead route.

The Lead delegates bulk implementation to Workers in parallel batches and can use native edits, writes, and multi-file patches within the workspace for small tweaks, post-worker touch-ups, and `.pair/context.md` updates. All targets, including move destinations, must be free of active claims. Worker concurrency and retry settings apply separately.

The defaults are **GPT‑6.3 Astra High** and **DeepSeek‑V4.1‑Flash‑1214 High**. DeepSeek serves [1214 via the rolling `deepseek-flash` ID](https://api-docs.deepseek.com/news/news261214.md), not a dated route. The role prompts in `prompts.js` ask the Worker to diagnose the symptom, parallelize independent reads, reuse existing code and look for false positives. Task details stay in the task message for [context caching](https://api-docs.deepseek.com/guides/kv_cache/). OpenCode handles [thinking and tool-call history](https://api-docs.deepseek.com/guides/thinking_mode/). The optional [OpenAI context cap](https://opencode.ai/docs/providers#context-limits) is an OpenCode setting, independent of Pair.

`/pair status` records a model-free status note, and `/pair prompts [lead|worker|reviewer]` displays the exact active system prompts in the timeline (zero tokens). You can also inspect and copy all role prompts directly from the **System prompts** row in the composer pill, the **View system prompts** command, or the **System prompts** section inside **Pair settings**. The Desktop menu shows active work, the ten latest completed tasks, assigned Worker routes and last recorded check states. Root usage includes the **whole root session**, including work before Pair was enabled. Worker usage sums the most recent cumulative native usage recorded per child at settlement, including fixes. The fraction shows reporting coverage. Costs are OpenCode's reported USD values, not billing or estimated savings.

## Workflow

Use OpenCode's **Plan** agent for planning. Switch to an implementation agent to delegate. The Lead can use one `pair_run` call for a bounded change:

```json
{
  "request_id": "pagination-01",
  "task_key": "pagination",
  "files": ["src/pagination.js"],
  "inputs": ["tests/pagination.test.js"],
  "objective": "Return a cursor only when another page exists.",
  "constraints": "Keep the public response format and dependencies unchanged.",
  "acceptance": "An empty page and the final full page both return a null cursor.",
  "checks": ["unit"]
}
```

1. `files` are exact writable paths; `inputs` are reference paths covered by the revision, not a read allowlist. Declare dependencies here. Workers may inspect other files for context. Empty or omitted `checks` select applicable defaults. Reusing the same `request_id` in this root retrieves the same task; a different contract with that ID is rejected. Reuse the `task_key` across genuine attempts to keep the shared attempt budget.
2. `pair_run` waits for the child, runs selected checks and returns a receipt. A failing check can trigger a narrower fix in the same child. Automatic and manual repairs share `maxFixes` per child and `maxAttempts` per task key. `fixesLeft` reflects both limits. At zero, do not call `pair_fix`: inspect the outstanding defect, correct it in scope if allowed, and use `pair_verify`, or report a blocker. Automatic repair also stops on repeated failure fingerprints, a Worker `pair_block` report, process errors or stale files. To disable repair rounds set `maxFixes` to `0`.
3. Start independent `pair_delegate` calls concurrently (normally two, leaving one slot for review). `pair_wait` joins new work and runs the same checks, review and automatic repairs as `pair_run`; use `task_id` to join just one job. `pair_fix` resumes the original child only if its route, instructions and scope still match. Turning Pair off does not cancel workers; use native controls. A pending queue acknowledgement keeps file claims until execution settles or cancellation is observed.
4. `pair_result` takes `task_id` or `request_id`; `detail: true` expands the diff and adds inputs, elapsed time, reviewer usage and acceptance evidence. `pair_status` defaults to outstanding work and capacity; `detail: true` includes usage, first-pass counts, fixes and reviews. Reviewers consume slots and count toward usage, not implementation totals. Use `pair_verify` for stale receipts. It does not start automatic repairs.
5. Inspect the actual diff, including untracked files, and run any additional integrated checks. `pair_accept` requires `task_id`, the reviewed `revision` from the receipt, and `evidence` describing the observed changes and results. A changed input or output, overlapping active writer, blocker or failed named check prevents acceptance. Reverify and review again after changes. Older tasks without a revision need `pair_verify` first. With no named checks, a manual acceptance remains labelled **unverified**.

### Keeping the Lead informed

`pair_outline({files: ["src/producer.py", "src/consumer.py"]})` uses local pattern matching to list selected declarations with source line numbers. No model summarizes the code. It recognizes common multiline Python signatures and labels methods with their class. Use `query: "resolve"` to filter by a case-insensitive substring before selecting up to 35 declarations per file. Counts describe detected declarations. The index can omit decorators, nested functions, unusual syntax and dynamic definitions. It accepts 1–6 relative paths, checks read permission, and skips files larger than 256 KiB. Confirm behavior by reading the actual source, callers and tests.

#### Lead tool previews

With Pair enabled, the Lead gets a marked preview for large plain-text results when it saves space:

- Broad code reads of 12,000+ characters show the beginning, selected declarations and the end. The preview indexes only the returned lines. Use `pair_outline` for declarations beyond OpenCode's read limit. Set `offset` or `limit` on `read` for the exact current source. Documents and mixed media are excluded from preview compression.
- Shell output over 4,500 characters keeps the beginning, end and a sample of diagnostic lines from the middle. Verbose successful `unittest` reports can omit repetitive `... ok` lines. Search results over 4,000 characters show the beginning and end. Previews can omit important details.
- `pair_output({id: "..."})` retrieves the original result in pages without rerunning the command. Use the `offset` supplied by the preceding page, or set `limit` (up to 16,000 UTF-16 code units). This is a snapshot of what OpenCode returned; it cannot recover text already omitted by OpenCode. Only the originating Lead session can expand it. Storage is in memory (96 results or four million characters per plugin instance); older entries expire on eviction, disabling Pair or plugin reload. Do not repeat a side effect to recreate an expired result.

Keep stable API names, invariants and test commands in `.pair/context.md`. Put decisions specific to one milestone in `pair_batch.interfaces`. Pair includes that text in every task contract, reviewer brief and request fingerprint. Existing code remains authoritative: a worker should flag a conflict rather than invent a compatible-looking name. Use `after` to sequence work that needs the producer's actual source, and list that source under `inputs` so changes invalidate verification.

```json
{
  "batch_id": "lookup-1",
  "interfaces": "catalog.lookup(key: str) returns Item or None. UI calls lookup('missing') and displays 'Not found' for None. Catalog owns lookup, UI owns the call and integration test.",
  "integration_checks": ["unit"],
  "tasks": [
    {
      "task_key": "catalog", "files": ["catalog.py", "test_catalog.py"],
      "objective": "Implement lookup", "constraints": "Reuse Item", "acceptance": "Known and missing keys are tested"
    },
    {
      "task_key": "ui", "after": ["catalog"], "inputs": ["catalog.py"],
      "files": ["ui.py", "test_ui.py"], "objective": "Wire lookup into search",
      "constraints": "Keep the current UI", "acceptance": "Exercise a missing key through the real catalog"
    }
  ]
}
```

`integration_checks` is optional. Select a registered project suite (here `unit`), separate from the per-file checks. Once all nodes succeed, Pair runs the selected commands sequentially on the combined workspace, stopping on failure. The batch `ok` flag requires every task to be accepted and any requested integration suite to pass. Individual task receipts remain available when integration fails. A blocked, skipped, failed or stale suite requires attention. Changes during the suite are detected for declared files and inputs only. A successful command returns its name, exit code and duration; a failing command also includes a bounded output tail. Use a focused rerun for full diagnostics.

### Independent review, efficiency guardrails, and quick changes

`defaultReview` defaults to `"lead"`: the Lead inspects the returned diff (up to 6,000 characters in compact receipts, 24,000 with `detail`), makes small direct tweaks when cheaper than another worker round-trip, and accepts via `pair_accept(task_id, revision, evidence)` or `pair_accept(task_id, evidence, verify=true)`. If a finished diff looks unexpectedly tricky, the Lead can escalate it on demand via `pair_verify(task_id, review="independent")`.

`review: "independent"` runs a read-only reviewer child (using `reviewer` route, or `worker` if blank) with the contract, check results, optional symbol map of large inputs, and either an inline diff (<= 4,000 characters) or compact line-range diffstat. Its tools are `read`, `glob`, `grep` (capped at 16 calls on initial review, 8 on follow-ups; third-party dirs like `.venv`/`node_modules`/`site-packages` excluded) and `pair_verdict` (report <= 2,500 chars). Follow-up repair rounds reuse the same reviewer session with only the incremental diff since the last review for KV-cache efficiency. `review: "auto"` triggers independent review only for large/broad changes (4+ code files, 150+ changed code lines, 80+ lines without behavioral checks, or unavailable baselines). Input-only changes re-run checks without discarding a passing peer verdict on unchanged output files. A manual Lead `pair_fix` after a passing peer review defaults to Lead verification unless `review: "independent"` is requested.

**High-leverage milestone pipeline (minimizes Lead turns & context):**
- **One-shot DAG batch (`pair_batch`):** Accepts 1–12 tasks with `after` dependencies in a single Lead turn. Runs independent tasks in parallel (automatically serializing overlapping files), chains dependent tasks onto warm workers when context is lean, runs checks and bounded repairs, skips dependents of failed/stale tasks, and returns a compact milestone summary. Smart auto-acceptance (`auto_accept: true` default) requires a non-empty diff, fresh (non-stale) files, and either a passing behavioral check (never `python-syntax` alone), a passing independent review, or a docs/config-only diff; everything else lands in `needsAttention`.
- **Responsive waiting:** If you send a message while Lead is waiting inside `pair_batch`, `pair_run`, `pair_quick_fix`, or `pair_wait`, the tool yields immediately (`yieldedForUser: true`) so Lead can answer you right away while workers keep running in the background and automatically wake Lead when finished.
- **Shared worker orientation (`.pair/context.md`):** The Lead maintains `.pair/context.md` describing project purpose, module map, invariants, and test commands (no artificial char cap). Pair snapshots and injects it into every Worker and Reviewer system prompt so KV-cache is shared across workers without mutating active sessions.
- **Batch acceptance & 230K Lead auto-compaction:** `pair_accept` accepts either a single task or a `tasks` array. At a successful batch, an acceptance or idle, Pair checks the last measured input in the active context, including cache reads and writes. It can queue a summary at 230K tokens when no Pair claims are active. This threshold is a checkpoint, not a hard window cap. Failed requests, pre-compaction usage and JSON size do not trigger compaction. With missing usage, Pair skips automatic compaction and starts fresh workers instead of assuming a small context.

**Worker & Lead efficiency features:**
- **Auto-discovered Python behavioral tests (`python-tests`):** When `python` is configured, empty `checks` or `["python-syntax"]` add mapped checks and discover sibling `test_<module>.py` / `tests/test_<module>.py` and declared tests. Within that verification, Pair omits a discovered whole module already covered by a named `python -B -m unittest -q` check with the same interpreter. Other runners, filtered tests, discovery, different flags and different interpreters remain independent. No passing result is reused across revisions or in place of a final integration suite.
- **Per-task effort override:** Workers use your configured worker variant as-is (e.g. `#max`), with optional per-task override via `effort: "low" | "medium" | "high" | "max"`.
- **Auto-compaction before repairs:** If a worker's active context exceeds ~120K tokens before a repair round, Pair runs `session.compact` first so fixes run in a lean context.
- **Warm worker continuation:** Pass `continue_from: "<prior task_id>"` on `pair_run`/`pair_delegate` to reuse a finished, lean (<100K tokens) worker session on sequential tasks editing the same files, with automatic fallback to a fresh worker if ineligible.
- **Parallel wake-on-first:** `pair_wait(any=true)` returns as soon as the first parallel worker finishes, keeping the Lead's prompt cache warm instead of blocking for 10+ minutes.
- **Symbol maps, read deduplication & shell capping:** Large input/target files (>8 KB) get a compact class/function line-number map in the brief; identical unchanged re-reads (>2 KB) return a 1-line reference stub (cleared automatically on compaction); verbose worker `shell` outputs (>4.5 KB) keep head+tail.

Diffs compare against the pre-task state (and the last reviewed snapshot for incremental reviews). Task briefs are persisted in the ledger so reviews survive plugin reloads; file baselines remain in memory (32 tasks, 512 KiB per snapshot) and fall back to direct file reads if evicted. Failed checks pass a bounded sanitized tail of stdout/stderr to the worker so it does not waste a turn re-running the check just to see the traceback.

`pair_quick_fix` takes `task_key`, `file`, `spec` and optional `checks`, `request_id`, `auto_accept`. The default is Lead acceptance. To opt in to automatic acceptance, the operator must also map the exact file to a trusted behavioral check in `projects[absoluteDirectory].quickAccept`. The check must pass, the complete diff must modify an existing file by at most 12 added/removed lines on the first attempt, and no peer review may be required. Syntax alone never qualifies.

### Named checks

Optional plugin settings for a specific location:

```json
{
  "projects": {
    "C:/code/example": {
      "context": "Reuse existing adapters. Only the Lead runs live experiments.",
      "python": "C:/code/example/.venv/Scripts/python.exe",
      "checks": { "parser": [".venv/Scripts/python.exe", "-B", "-m", "unittest", "-q", "test_parser"] },
      "checkFor": { "parser.py": "parser" }
    }
  }
}
```

`context` supplies up to 1,200 characters of shared project conventions to fresh workers and reviewers. `checkFor` maps basenames, including their `test_` counterparts, to registered commands. `python` (also available globally) enables an isolated, non-executing `python-syntax` compile check of the declared `.py` files. Explicit checks other than `python-syntax` alone replace the defaults.

Configure `options.checks` in the plugin entry, using commands appropriate to the workspace. Each name maps to a fixed executable and literal arguments. Pair asks OpenCode to evaluate the Lead's `shell` permission on the command, then starts the process directly in the task directory without a shell. This is not the native shell tool or its command scanner. On Windows use an executable, not a `.cmd` shim. The direct process has a two-minute timeout. Use non-interactive checks that don't modify the working files. The check arguments can be included in a fix brief; keep credentials out of them.

Pair records check names, exit codes, durations and a bounded-output fingerprint for failures. The revision covers the declared files and inputs, including missing files, not unrelated dependencies. The Lead remains responsible for integrated acceptance. `pair_result` rechecks the revision; the status menu shows historical records.

Pair checks writes through the model's file tools. It is not a filesystem sandbox or transactional workspace, and it cannot take back text already streamed by the Lead. Native shell commands, other sessions, and external editors do not participate in Pair's file claims. Acceptance is a Lead record, not proof that the supplied checks were sufficient. Neither faster completion nor cost savings are implied by routing work to a second model.

## Development

Targets OpenCode V2.6. Run `node --test` with Node 24 and Python 3 available as `python`. Edit `plugin.js` and its modules, then run `npm install` and `npm run build:server` to regenerate `server.js`. The Desktop UI is loaded from `gui/plugin.toml`. The bundled server avoids stale imported modules when OpenCode reloads the plugin.
