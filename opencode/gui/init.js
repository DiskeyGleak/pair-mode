const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const COL_PAGE = Object.freeze({ gap: 16, w: "full" })
const COL_GAP_SM = Object.freeze({ gap: 8, w: "full" })
const ROW_BETWEEN = Object.freeze({ align: "center", justify: "between", gap: 8, w: "full", wrap: true })
const ROW_CENTER = Object.freeze({ align: "center", gap: 8 })
const ROW_END = Object.freeze({ align: "center", justify: "end", gap: 8, w: "full" })
const TEXT_WEAK = Object.freeze({ size: 12, color: "text-weak" })
const TEXT_DANGER = Object.freeze({ size: 13, color: "status-danger" })
const DIALOG_BODY = Object.freeze({ gap: 12, pad: 16, w: "full", h: "full" })

function failure(error) {
  if (!error) return "Unknown error"
  if (typeof error === "string") return error
  return error.data?.message || error.message || String(error)
}

function parseIntInRange(raw, min, max) {
  const trimmed = String(raw ?? "").trim()
  if (!/^-?\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isInteger(value) || value < min || value > max) return null
  return value
}

function splitRoute(route) {
  const raw = String(route || "")
  if (!raw) return ["", ""]
  const idx = raw.indexOf("#")
  return idx === -1 ? [raw, ""] : [raw.slice(0, idx), raw.slice(idx + 1)]
}

function isRouteAvailable(route, catalog) {
  if (!route || !Array.isArray(catalog)) return false
  const [modelRoute, variant] = splitRoute(route)
  const item = catalog.find((entry) => entry.route === modelRoute)
  if (!item) return false
  return !variant || (item.variants ?? []).includes(variant)
}

function usageText(t, info) {
  if (!info) return "—"
  const usd = Number.isFinite(info.cost) ? `$${info.cost.toFixed(4)}` : "—"
  if (!info.tokens) return usd
  const cacheRead = info.tokens.cache?.read ?? 0
  return `${info.tokens.input} / ${info.tokens.output} ${t("inOut")} · ${cacheRead} ${t("cache")} · ${usd}`
}

module.exports = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Tabs = ctx.GetService("Tabs")
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  const Layout = ctx.GetService("Layout")
  const System = ctx.GetService("System")
  const I18n = ctx.GetService("I18n")

  const t = (key) => I18n.T(key)
  const changed = ctx.CreateSignal()
  let lastSession = Sessions.Routed() || null

  // Host-owned editors for Settings inputs
  const leadNoteEditor = ctx.CreateEditor("")
  const workerNoteEditor = ctx.CreateEditor("")
  const maxParallelEditor = ctx.CreateEditor("")
  const maxAttemptsEditor = ctx.CreateEditor("")
  const maxFixesEditor = ctx.CreateEditor("")
  let syncingEditors = false

  // Status pill state
  let currentStatus = null // { sessionId, directory, view }
  let statusBusy = false
  let statusPending = false
  let statusQueued = false
  let statusQueuedAlert = false
  let statusGeneration = 0
  let pollTimer = null
  let disposed = false

  // Settings page state
  let settingsSession = null
  let settingsLoadedKey = null
  let settingsGeneration = 0
  let configuration = null
  let draft = null
  let settingsLoading = false
  let settingsSaving = false
  let queuedWorkerOverride = undefined
  let settingsError = ""
  let settingsPrompts = null
  let settingsPromptRole = "lead"

  // Prompt dialog state
  let dialogSession = null
  let dialogGeneration = 0
  let dialogPrompts = null
  let dialogLoading = false
  let dialogError = ""
  let dialogPromptRole = "lead"

  function notify() {
    changed.Fire()
  }

  function rpcOptions(session) {
    const opts = {}
    if (session?.serverId) opts.server = session.serverId
    if (session?.directory) opts.directory = session.directory
    return opts
  }

  async function callRpc(method, input, session) {
    const res = await Server.RpcAsync("pair-mode", method, input ?? {}, rpcOptions(session))
    if (!res || !res.ok) {
      const msg =
        res?.json?.data?.message ||
        res?.json?.error?.message ||
        res?.json?.message ||
        res?.error ||
        res?.text ||
        `RPC ${method} failed (${res?.status ?? 0})`
      throw new Error(msg)
    }
    const body = res.json
    if (body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "output")) {
      return body.output
    }
    return body
  }

  function tabFallbackSession() {
    try {
      const tabs = Tabs.List() || []
      const tab = tabs.find((item) => item.active && item.directory) || tabs.find((item) => item.directory)
      if (!tab) return null
      return {
        id: tab.sessionId || "",
        serverId: tab.server || "",
        directory: tab.directory || "",
      }
    } catch {
      return null
    }
  }

  function activeSession(explicit) {
    if (explicit?.directory) return explicit
    const routed = Sessions.Routed()
    if (routed?.directory) {
      lastSession = routed
      return routed
    }
    const tab = tabFallbackSession()
    if (tab?.directory) return tab
    return lastSession || explicit || routed || null
  }

  function sessionKey(session) {
    if (!session) return "default"
    return `${session.serverId || "local"}\n${session.directory || ""}\n${session.id || ""}`
  }

  function syncEditorsFrom(fields) {
    if (!fields) return
    syncingEditors = true
    try {
      leadNoteEditor.SetText(String(fields.leadNote ?? ""))
      workerNoteEditor.SetText(String(fields.workerNote ?? ""))
      maxParallelEditor.SetText(String(fields.maxParallel ?? ""))
      maxAttemptsEditor.SetText(String(fields.maxAttempts ?? ""))
      maxFixesEditor.SetText(String(fields.maxFixes ?? ""))
    } finally {
      syncingEditors = false
    }
  }

  function currentFields() {
    return draft || configuration
  }

  function updateDraft(key, value) {
    const base = currentFields()
    if (!base) return
    if (key === "worker") {
      // Immediate worker save only succeeds when the saved Lead and Reviewer
      // routes are already valid in the catalog; during first-time setup with
      // unavailable defaults, keep worker in draft so both routes save together.
      const catalog = configuration?.models ?? []
      const savedLeadValid = isRouteAvailable(configuration?.lead, catalog)
      const savedReviewerValid = !configuration?.reviewer || isRouteAvailable(configuration.reviewer, catalog)
      if (savedLeadValid && savedReviewerValid) {
        if (value !== configuration?.worker) {
          void saveSettings(value)
        }
        return
      }
    }
    draft = { ...base, [key]: value }
    notify()
  }

  function bindNoteEditor(editor, fieldKey) {
    editor.Changed.Connect((text) => {
      if (syncingEditors) return
      const clipped = text.length > 400 ? text.slice(0, 400) : text
      if (clipped !== text) {
        syncingEditors = true
        try {
          editor.SetText(clipped)
        } finally {
          syncingEditors = false
        }
      }
      updateDraft(fieldKey, clipped)
    })
  }

  function bindIntEditor(editor, fieldKey, min, max) {
    editor.Changed.Connect((text) => {
      if (syncingEditors) return
      const parsed = parseIntInRange(text, min, max)
      updateDraft(fieldKey, parsed === null ? text : parsed)
    })
  }

  bindNoteEditor(leadNoteEditor, "leadNote")
  bindNoteEditor(workerNoteEditor, "workerNote")
  bindIntEditor(maxParallelEditor, "maxParallel", 1, 8)
  bindIntEditor(maxAttemptsEditor, "maxAttempts", 1, 64)
  bindIntEditor(maxFixesEditor, "maxFixes", 0, 10)

  async function refreshStatus(alert = false) {
    const session = Sessions.Routed()
    if (!session || !session.id || !session.directory) {
      if (currentStatus) {
        currentStatus = null
        notify()
      }
      schedulePoll()
      return
    }
    if (disposed) return
    if (statusBusy || statusPending) {
      statusQueued = true
      statusQueuedAlert = statusQueuedAlert || alert
      return
    }
    const rev = statusGeneration
    statusBusy = true
    try {
      const view = await callRpc("status", { sessionID: session.id }, session)
      if (!disposed && statusGeneration === rev) {
        currentStatus = { sessionId: session.id, directory: session.directory, view }
        notify()
      }
    } catch (error) {
      if (alert && !disposed) Toast.Error(t("error"), failure(error))
    } finally {
      statusBusy = false
      if (!disposed && statusQueued) {
        const nextAlert = statusQueuedAlert
        statusQueued = false
        statusQueuedAlert = false
        void refreshStatus(nextAlert)
      } else {
        schedulePoll()
      }
    }
  }

  function schedulePoll() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    if (disposed) return
    const view = currentStatus?.view
    const ms = view?.pending || view?.busy ? 3000 : 30000
    pollTimer = setTimeout(() => {
      pollTimer = null
      void refreshStatus(false)
    }, ms)
  }

  async function toggleEnabled(session, enabled) {
    if (!session?.id || statusPending) return
    statusPending = true
    statusGeneration += 1
    notify()
    let succeeded = false
    try {
      const view = await callRpc("setEnabled", { sessionID: session.id, enabled }, session)
      const routed = Sessions.Routed()
      if (routed && routed.id === session.id) {
        currentStatus = { sessionId: session.id, directory: session.directory, view }
      }
      succeeded = true
    } catch (error) {
      Toast.Error(t("error"), failure(error))
    } finally {
      statusPending = false
      notify()
      if (!disposed && (!succeeded || statusQueued)) {
        const nextAlert = statusQueuedAlert
        statusQueued = false
        statusQueuedAlert = false
        void refreshStatus(nextAlert)
      } else {
        schedulePoll()
      }
    }
  }

  async function loadSettings(explicitSession) {
    const session = activeSession(explicitSession || settingsSession)
    settingsSession = session
    settingsLoadedKey = sessionKey(session)
    const gen = ++settingsGeneration
    settingsLoading = true
    settingsError = ""
    notify()
    try {
      const promptInput = session?.id ? { sessionID: session.id } : {}
      const [cfg, prompts] = await Promise.all([
        callRpc("settings", {}, session),
        callRpc("prompts", promptInput, session),
      ])
      if (disposed || gen !== settingsGeneration) return
      configuration = cfg
      settingsPrompts = prompts
      draft = null
      syncEditorsFrom(cfg)
    } catch (error) {
      if (disposed || gen !== settingsGeneration) return
      settingsError = failure(error)
    } finally {
      if (gen === settingsGeneration) {
        settingsLoading = false
        notify()
      }
    }
  }

  async function saveSettings(workerOverride) {
    const hasWorkerOverride = workerOverride !== undefined
    if (settingsLoading) return
    if (settingsSaving) {
      if (hasWorkerOverride) queuedWorkerOverride = workerOverride
      return
    }
    const source = hasWorkerOverride ? configuration : currentFields()
    if (!source) return
    const { models, directory } = source
    // Construct an explicit allowlist matching rpc.js save schema (additionalProperties: false).
    const payload = {
      revision: source.revision,
      defaultReview: source.defaultReview ?? "lead",
      lead: source.lead ?? "",
      worker: hasWorkerOverride ? workerOverride : (source.worker ?? ""),
      reviewer: source.reviewer ?? "",
      leadNote: source.leadNote ?? "",
      workerNote: source.workerNote ?? "",
      maxParallel: source.maxParallel,
      maxAttempts: source.maxAttempts,
      maxFixes: source.maxFixes,
    }
    const session = activeSession(settingsSession)
    settingsSaving = true
    settingsError = ""
    notify()
    try {
      const saved = await callRpc("save", payload, session)
      configuration = { ...saved, models, directory }
      if (hasWorkerOverride && draft) {
        draft = { ...draft, worker: saved.worker, revision: saved.revision }
      } else {
        draft = null
        syncEditorsFrom(configuration)
      }
      Toast.Success(hasWorkerOverride ? `${t("workerSaved")}: ${saved.worker}` : t("saved"))
      void refreshStatus(true)
      try {
        const promptInput = session?.id ? { sessionID: session.id } : {}
        settingsPrompts = await callRpc("prompts", promptInput, session)
      } catch (promptError) {
        settingsError = failure(promptError)
      }
    } catch (error) {
      if (hasWorkerOverride) {
        draft = { ...(draft || configuration), worker: workerOverride }
      }
      settingsError = failure(error)
    } finally {
      settingsSaving = false
      notify()
      if (!disposed && queuedWorkerOverride !== undefined) {
        const nextWorker = queuedWorkerOverride
        queuedWorkerOverride = undefined
        if (nextWorker !== configuration?.worker) {
          void saveSettings(nextWorker)
        }
      }
    }
  }

  async function loadDialogPrompts(explicitSession) {
    const session = activeSession(explicitSession || dialogSession)
    dialogSession = session
    const gen = ++dialogGeneration
    dialogLoading = true
    dialogError = ""
    notify()
    try {
      const input = session?.id ? { sessionID: session.id } : {}
      const result = await callRpc("prompts", input, session)
      if (disposed || gen !== dialogGeneration) return
      dialogPrompts = result
    } catch (error) {
      if (disposed || gen !== dialogGeneration) return
      dialogError = failure(error)
    } finally {
      if (gen === dialogGeneration) {
        dialogLoading = false
        notify()
      }
    }
  }

  function openSettings() {
    settingsSession = Sessions.Routed() || null
    void loadSettings(settingsSession)
    Layout.OpenSettings("pair-mode")
  }

  function openPrompts(session) {
    dialogSession = session || Sessions.Routed() || null
    void loadDialogPrompts(dialogSession)
    Dialog.Open("prompts")
  }

  function renderPromptInspector(opts) {
    const { keyPrefix, data, loading, error, role, onRoleChange, onReload, maxLines } = opts
    const text = data?.prompts?.[role] ?? ""
    const roleOptions = [
      { value: "lead", label: t("lead") },
      { value: "worker", label: t("worker") },
      { value: "reviewer", label: t("reviewer") },
    ]
    const copy = () => {
      if (!text) return
      System.CopyText(text)
      Toast.Success(t("copied"))
    }
    return ui.col(COL_GAP_SM, [
      error ? ui.text(error, TEXT_DANGER) : null,
      loading && !data
        ? ui.row(ROW_CENTER, [ui.loader(), ui.text(t("loadingPrompts"), TEXT_WEAK)])
        : null,
      data
        ? ui.col(COL_GAP_SM, [
            ui.row(ROW_BETWEEN, [
              ui.row(ROW_CENTER, [
                ui.select({
                  key: `${keyPrefix}-role`,
                  label: t("promptRole"),
                  value: role,
                  options: roleOptions,
                  onChange: (ev) => onRoleChange(ev.value || "lead"),
                }),
                ui.text(
                  `${data.pinned ? t("pinnedPrompt") : t("savedPrompt")} · ${text.length} ${t("chars")}`,
                  TEXT_WEAK,
                ),
              ]),
              ui.row(ROW_CENTER, [
                onReload
                  ? ui.button({
                      key: `${keyPrefix}-reload`,
                      text: t("reload"),
                      variant: "neutral",
                      disabled: loading,
                      onPress: () => void onReload(),
                    })
                  : null,
                ui.button({
                  key: `${keyPrefix}-copy`,
                  text: t("copyPrompt"),
                  variant: "neutral",
                  disabled: !text,
                  onPress: copy,
                }),
              ]),
            ]),
            ui.code({
              key: `${keyPrefix}-code`,
              content: text,
              language: "text",
              wrap: true,
              maxLines,
            }),
          ])
        : null,
    ])
  }

  function renderRoleSection(role, fields, catalog, disabled, noteEditor) {
    const [modelRoute, variant] = splitRoute(fields[role])
    const available = catalog.find((item) => item.route === modelRoute)
    const modelOptions = catalog.map((item) => ({
      value: item.route,
      label: `${item.name} (${item.route})`,
    }))
    const variantOptions = [
      { value: "", label: t("default") },
      ...(available?.variants ?? []).map((id) => ({ value: id, label: id })),
    ]
    return ui.settingsList({ title: t(role) }, [
      ui.settingsRow(
        { id: `${role}-model`, title: t("model") },
        ui.select({
          w: 280,
          key: `${role}-model-select`,
          label: `${t(role)} · ${t("model")}`,
          value: modelRoute,
          placeholder: modelRoute || t("select"),
          options: modelOptions,
          disabled,
          onChange: (ev) => updateDraft(role, ev.value || ""),
        }),
      ),
      ui.settingsRow(
        { id: `${role}-variant`, title: t("variant") },
        ui.select({
          w: 280,
          key: `${role}-variant-select`,
          label: `${t(role)} · ${t("variant")}`,
          value: variant,
          placeholder: variant || t("default"),
          options: variantOptions,
          disabled: disabled || !available,
          onChange: (ev) => {
            const id = ev.value || ""
            updateDraft(role, `${modelRoute}${id ? `#${id}` : ""}`)
          },
        }),
      ),
      ui.settingsRow(
        { id: `${role}-note`, title: t("note") },
        ui.field({
          w: 280,
          multiline: true,
          key: `${role}-note-field`,
          label: `${t(role)} · ${t("note")}`,
          editor: noteEditor,
          disabled,
        }),
      ),
    ])
  }

  function renderReviewerSection(fields, catalog, disabled) {
    const [modelRoute, variant] = splitRoute(fields.reviewer)
    const available = catalog.find((item) => item.route === modelRoute)
    const modelOptions = [
      { value: "", label: t("followWorker") },
      ...catalog.map((item) => ({
        value: item.route,
        label: `${item.name} (${item.route})`,
      })),
    ]
    const variantOptions = [
      { value: "", label: t("default") },
      ...(available?.variants ?? []).map((id) => ({ value: id, label: id })),
    ]
    return ui.settingsList({ title: t("reviewer") }, [
      ui.settingsRow(
        { id: "reviewer-model", title: t("model") },
        ui.select({
          w: 280,
          key: "reviewer-model-select",
          label: `${t("reviewer")} · ${t("model")}`,
          value: modelRoute,
          placeholder: modelRoute || t("followWorker"),
          options: modelOptions,
          disabled,
          onChange: (ev) => updateDraft("reviewer", ev.value || ""),
        }),
      ),
      ui.settingsRow(
        { id: "reviewer-variant", title: t("variant") },
        ui.select({
          w: 280,
          key: "reviewer-variant-select",
          label: `${t("reviewer")} · ${t("variant")}`,
          value: variant,
          placeholder: variant || t("default"),
          options: variantOptions,
          disabled: disabled || !available,
          onChange: (ev) => {
            const id = ev.value || ""
            updateDraft("reviewer", modelRoute ? `${modelRoute}${id ? `#${id}` : ""}` : "")
          },
        }),
      ),
    ])
  }

  function renderSettingsPage() {
    const routed = activeSession(settingsSession)
    const key = sessionKey(routed)
    if (!settingsLoading && settingsLoadedKey !== key) {
      settingsLoadedKey = key
      task.defer(() => void loadSettings(routed))
    }

    const fields = currentFields()
    const busy = settingsSaving || settingsLoading
    const catalog = fields?.models ?? []

    const maxParallelValid = Number.isInteger(fields?.maxParallel) && fields.maxParallel >= 1 && fields.maxParallel <= 8
    const maxAttemptsValid = Number.isInteger(fields?.maxAttempts) && fields.maxAttempts >= 1 && fields.maxAttempts <= 64
    const maxFixesValid = Number.isInteger(fields?.maxFixes) && fields.maxFixes >= 0 && fields.maxFixes <= 10
    const canSave = !busy && Boolean(draft) && Boolean(fields?.lead) && Boolean(fields?.worker) &&
      maxParallelValid && maxAttemptsValid && maxFixesValid

    const displayDir = configuration?.directory || routed?.directory
    return ui.col(COL_PAGE, [
      displayDir ? ui.text(displayDir, TEXT_WEAK) : null,
      settingsError ? ui.text(settingsError, TEXT_DANGER) : null,
      !fields
        ? settingsLoading
          ? ui.row(ROW_CENTER, [ui.loader(), ui.text(t("loading"), TEXT_WEAK)])
          : null
        : ui.col(COL_PAGE, [
            renderRoleSection("lead", fields, catalog, busy, leadNoteEditor),
            renderRoleSection("worker", fields, catalog, busy, workerNoteEditor),
            renderReviewerSection(fields, catalog, busy),
            ui.settingsList({ title: t("limits") }, [
              ui.settingsRow(
                { id: "default-review", title: t("defaultReview") },
                ui.select({
                  w: 280,
                  key: "default-review-select",
                  label: t("defaultReview"),
                  value: fields.defaultReview ?? "lead",
                  options: [
                    { value: "lead", label: t("reviewLead") },
                    { value: "auto", label: t("reviewAuto") },
                    { value: "independent", label: t("reviewIndependent") },
                  ],
                  disabled: busy,
                  onChange: (ev) => updateDraft("defaultReview", ev.value || "lead"),
                }),
              ),
              ui.settingsRow(
                { id: "max-parallel", title: t("maxParallel") },
                ui.field({
                  w: 96,
                  key: "max-parallel-field",
                  label: t("maxParallel"),
                  editor: maxParallelEditor,
                  invalid: !maxParallelValid,
                  disabled: busy,
                }),
              ),
              ui.settingsRow(
                { id: "max-attempts", title: t("maxAttempts") },
                ui.field({
                  w: 96,
                  key: "max-attempts-field",
                  label: t("maxAttempts"),
                  editor: maxAttemptsEditor,
                  invalid: !maxAttemptsValid,
                  disabled: busy,
                }),
              ),
              ui.settingsRow(
                { id: "max-fixes", title: t("maxFixes") },
                ui.field({
                  w: 96,
                  key: "max-fixes-field",
                  label: t("maxFixes"),
                  editor: maxFixesEditor,
                  invalid: !maxFixesValid,
                  disabled: busy,
                }),
              ),
              ui.settingsRow(
                { id: "save", title: t("save") },
                ui.button({
                  key: "save-settings-btn",
                  text: t("save"),
                  variant: "primary",
                  loading: settingsSaving,
                  disabled: !canSave,
                  onPress: () => void saveSettings(),
                }),
              ),
            ]),
            ui.settingsList({ title: t("systemPrompts") }, [
              ui.box({ pad: 12, w: "full" }, [
                renderPromptInspector({
                  keyPrefix: "settings-prompt",
                  data: settingsPrompts,
                  loading: settingsLoading,
                  error: "",
                  role: settingsPromptRole,
                  onRoleChange: (role) => {
                    settingsPromptRole = role
                    notify()
                  },
                  onReload: null,
                  maxLines: 22,
                }),
              ]),
            ]),
          ]),
    ])
  }

  const settingsPage = ctx.AddSettingsPage({
    id: "pair-mode",
    title: t("title"),
    description: t("hint"),
    render: () => renderSettingsPage(),
    renderActions: () =>
      ui.button({
        key: "reload-settings-btn",
        text: t("reload"),
        variant: "neutral",
        disabled: settingsSaving || settingsLoading,
        onPress: () => void loadSettings(settingsSession),
      }),
  })

  ctx.AddDialog({
    id: "prompts",
    title: t("systemPrompts"),
    size: "x-large",
    render: () =>
      ui.col(DIALOG_BODY, [
        ui.dialogHeader({ title: t("systemPrompts") }),
        renderPromptInspector({
          keyPrefix: "dialog-prompt",
          data: dialogPrompts,
          loading: dialogLoading,
          error: dialogError,
          role: dialogPromptRole,
          onRoleChange: (role) => {
            dialogPromptRole = role
            notify()
          },
          onReload: () => loadDialogPrompts(dialogSession),
          maxLines: 26,
        }),
        ui.row(ROW_END, [
          ui.button({
            key: "close-prompts-btn",
            text: t("close"),
            variant: "neutral",
            onPress: () => Dialog.Close(),
          }),
        ]),
      ]),
  })

  ctx.AddCommand({
    id: "settings",
    title: t("configure"),
    run: openSettings,
  })

  ctx.AddCommand({
    id: "prompts",
    title: t("viewPrompts"),
    run: () => openPrompts(),
  })

  const pill = ctx.AddComposerPill({
    id: "pair",
    show(props) {
      if (!currentStatus || currentStatus.sessionId !== props.sessionId) return null
      const view = currentStatus.view
      if (!view) return null
      const session = Sessions.Get(props.sessionId) || {
        id: props.sessionId,
        directory: props.directory,
      }
      const actionable = !view.busy && !statusPending
      const rows = [
        {
          id: "toggle",
          label: t(view.enabled ? "disable" : "enable"),
          ...(actionable
            ? { run: () => void toggleEnabled(session, !view.enabled) }
            : { detail: t("busy") }),
        },
        { id: "settings", label: t("configure"), run: openSettings },
        { id: "prompts", label: t("systemPrompts"), run: () => openPrompts(session) },
        { id: "refresh", label: t("reload"), run: () => void refreshStatus(true) },
        { id: "lead", label: t("lead"), detail: view.lead || t("unset") },
        { id: "worker", label: t("nextWorker"), detail: view.worker || t("unset") },
      ]

      if (view.reviewer && view.reviewer !== view.worker) {
        rows.push({ id: "reviewer", label: t("reviewer"), detail: view.reviewer })
      }
      if (view.stats) {
        rows.push(
          { id: "slots", label: t("slots"), detail: String(view.slots) },
          { id: "firstPass", label: t("firstPass"), detail: `${view.stats.firstPass} / ${view.stats.accepted}` },
          { id: "reviews", label: t("reviews"), detail: String(view.stats.reviews) },
        )
      }
      if (view.settingsChanged) {
        rows.push({ id: "changed", label: t("changed"), tone: "warning" })
      }
      if (view.usage && view.total) {
        rows.push(
          { id: "rootUsage", label: t("rootUsage"), detail: usageText(t, view.usage.root) },
          {
            id: "workerUsage",
            label: `${t("workerUsage")} (${view.usage.workers.reported}/${view.usage.workers.workers})`,
            detail: usageText(t, view.usage.workers),
          },
        )
      }
      if (!view.tasks?.length) {
        rows.push({ id: "empty", label: t("empty") })
      } else {
        for (const taskItem of view.tasks) {
          const detailParts = [
            taskItem.worker,
            taskItem.fixes ? `${taskItem.fixes} ${t("fixes")}` : "",
            taskItem.status === "review" && taskItem.fixesLeft != null
              ? `${t("remaining")}: ${taskItem.fixesLeft}`
              : "",
            taskItem.peer ? `${t("peer")}: ${t(taskItem.peer)}` : "",
            taskItem.blocker
              ? t(taskItem.blocker)
              : taskItem.verification && (taskItem.status === "review" || taskItem.status === "accepted")
                ? t(taskItem.verification === "failed" ? "failedCheck" : taskItem.verification)
                : "",
          ].filter(Boolean)
          rows.push({
            id: taskItem.id,
            label: `${taskItem.key} · ${t(taskItem.blocker ? "blocked" : taskItem.status)}`,
            detail: detailParts.join(" · "),
          })
        }
      }

      return {
        label: t(view.enabled ? "on" : "off"),
        tone: view.settingsChanged ? "warning" : view.enabled ? "success" : undefined,
        title: t("status"),
        rows,
      }
    },
  })

  changed.Connect(() => {
    settingsPage.Refresh()
    pill.Refresh()
  })

  Sessions.RoutedChanged.Connect((session) => {
    if (session?.directory) lastSession = session
    currentStatus = null
    notify()
    void refreshStatus(false)
  })

  Tabs.Changed.Connect(() => {
    const tab = tabFallbackSession()
    if (tab?.directory && (!lastSession || lastSession.directory !== tab.directory)) {
      lastSession = tab
      settingsSession = null
      notify()
    }
  })

  Sessions.Changed.Connect((session) => {
    const routed = Sessions.Routed()
    if (routed && session && session.id === routed.id) {
      void refreshStatus(false)
    }
  })

  ctx.Disposing.Connect(() => {
    disposed = true
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  })

  void refreshStatus(false)
})
