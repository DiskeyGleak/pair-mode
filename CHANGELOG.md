# Changelog / Журнал изменений

## 0.1.2

- Resolve task claims, worker write checks and Smart edit checks against the Session's current working directory (`workingDirectory` projection) instead of the immutable `session.header.cwd`. Every native launch now carries that directory as an explicit `cwd`, so a worker's relative writes target the files Smart claimed even after the Lead changes directory. Native sandbox and approval checks are unchanged.
- Fence profile-state writes per Host instance. A reloaded Host claims the sidecar and a disposed older instance can no longer commit a whole stale snapshot over newer settings or tasks; the durable writer marker also rejects a stale instance whose module state was re-evaluated.
- Replace the 750 ms `starting` grace timer with cross-reload launch reconciliation. A pending launch is registered in process-wide state, the new Host adopts that exact attempt instead of releasing the claim, and a native `subagent/start` event no longer promotes a task by itself.
- Keep only short state transitions in the shared Host queue: route validation and native launches run outside it, and the transition after a launch revalidates the attempt and claim before committing. A stalled launch no longer blocks worker settlement in another Session.
- Reject Client reads started before a settings save. A late `getState` response can no longer restore old values after Save applied the new revision, and a failed verification read keeps the saved snapshot visible.
- Remove the Windows junction explicitly before recursively deleting the path-policy test fixture, and add regression coverage for working-directory claims, cross-reload launch adoption, slow-launch isolation and stale settings reads.

## 0.1.1

- Check file claims across every live Pair session in the profile: two root sessions in the same workspace can no longer delegate the same file at once, and an offline root no longer holds a claim forever. The same check now applies to `pair_smart_fix`.
- Keep a live worker's claim across a same-process reload. A `starting` task with a live native child becomes `running` again; one with no child closes as interrupted after a short grace period.
- Carry a settings revision with every save. A stale settings view is rejected instead of overwriting a newer configuration.
- Apply the authoritative save response in the Client, so a successful save is not displayed with stale fields when the follow-up refresh fails; distinguish "saved but unverified".
- Allow Smart to apply small edits directly: at most 10 removed-plus-added lines per edit, 30 lines and five edits per turn, only when no Pair worker owns the file. `pair_smart_fix` remains for larger flagged exceptions and exhausted remainders.
- Warn in the composer when pinned prompt additions, not only routes, differ from the saved settings.
- Release worker tool restrictions when the worker policy plugin unloads; declare the current DSH compatibility range and use the absolute state endpoint.
- Add tests for cross-session claims, reload recovery, revision conflicts, pinned additions, worker cleanup and Client/locale dictionary parity.

### Initial feature set / Первая поставка

- Add the local `@local/dsh-pair-mode` bundle: per-session Pair switch, Smart/Lead and Cheap/Worker route settings, bounded prompt additions, delegation limits and a task panel. Retain the exact defaults documented in the [README](README.md); unavailable routes are not silently replaced.
- Introduce the managed Host workflow via `pair_delegate`, `pair_fix` and `pair_status`, with stable task keys, scoped workers without a shell, native plan-state checks and an active-worker completion wait. Smart executes acceptance commands and reviews the actual diff; the completion hook does not retract early streamed text.
- Write Pair settings atomically to a plugin-owned profile sidecar under `ctx.profileContext.home` without rewriting the profile patch. Document owner-controlled browser bypasses and the bounded direct-Smart-edit rule without promising universal Host enforcement.
- Add a [simulated and manual acceptance checklist](docs/ACCEPTANCE.md), a two-file smoke and usage/cost reporting guidance.
- Clarify independent Smart and Cheap route settings. Require an adapter-advertised effort when available, show invalid choices before saving, and explain when saved routes take effect.
- Revise both prompt kernels to v2: clearer acceptance criteria for Smart and explicit file scope, tool limits, and reporting for Cheap.
- Fix unreadable provider, model and effort options in the configuration selects: use the theme surface and primary-label tokens for the native popup instead of an unresolved background token and inherited text color.
- Clarify that Pair Mode is opt-in per session over the Standard preset, and that the internal Pair worker preset is not a conversation mode.

### Live fixes after first install / Исправления после первой установки

- Serve Client state over an exact owner-only Fetch route (`POST /api/pair-mode`) instead of a private RPC channel. The installed `connection.rpc.handle()` registration effect reads `webServer` through property access without that service injection and throws (`cannot get property "webServer" without inject`), and the `/api` interceptor is reserved by the API gateway, so neither generic carrier could mount. The route is registered by the Host plugin itself; the Client posts `{method, payload}`.
- Verified in the running Desktop instance: Host activation registers the prompt section, `pair-playbook` skill, `/pair` command, tools and the state route; the browser Client receives successful `getState` responses.
