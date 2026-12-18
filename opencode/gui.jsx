import { Command, ComposerPill, createKeyed, Plugin, SettingsPage } from "@opencode/plugin/gui"
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { Pair } from "./rpc.js"

const words = {
  en: {
    title: "Pair Mode", on: "Pair on", off: "Pair off", enable: "Enable Pair Mode", disable: "Disable Pair Mode",
    configure: "Pair settings", status: "Pair status", lead: "Lead", worker: "Worker", reviewer: "Reviewer", model: "Model",
    variant: "Variant", default: "Model default", followWorker: "Same as worker", note: "Optional instructions", select: "Select a model",
    limits: "Delegation & review", maxParallel: "Parallel workers", maxAttempts: "Attempts per task key",
    maxFixes: "Fix rounds per worker", save: "Save", reload: "Reload", saved: "Pair settings saved",
    loading: "Loading Pair settings…", empty: "No delegated tasks", unset: "Not configured", error: "Pair Mode",
    hint: "Worker model and variant save immediately for the next launch. Running workers keep their settings. Save other edits below.",
    changed: "Turn Pair off and back on for Lead, mode, default review or instruction changes.",
    nextWorker: "Next worker", workerSaved: "Saved for next launch", remaining: "repairs left",
    mode: "Delegation", auto: "Auto", economy: "Economy", strict: "Strict",
    defaultReview: "Default review", reviewLead: "Lead review", reviewAuto: "Auto (large diffs)", reviewIndependent: "Independent",
    adaptiveEffort: "Adaptive effort", adaptiveOn: "Medium first, high on retry", adaptiveOff: "Always use worker variant",
    systemPrompts: "System prompts", viewPrompts: "View system prompts", promptRole: "Role",
    copyPrompt: "Copy prompt", copied: "Prompt copied", pinnedPrompt: "Active session (pinned)", savedPrompt: "Saved settings preview",
    chars: "chars", close: "Close", loadingPrompts: "Loading system prompts…",
    blocked: "Blocked", decision: "Decision needed", scope: "Scope change needed", environment: "Environment issue",
    busy: "The root session is busy.", starting: "Starting", running: "Working", review: "Worker done · awaiting review",
    accepted: "Accepted by Lead", failed: "Worker failed", interrupted: "Interrupted",
    queued: "Queued", checking: "Checking", verified: "Checks passed", unverified: "No recorded checks", stale: "Recheck required",
    failedCheck: "Check failed", fixes: "fixes", rootUsage: "Root session", workerUsage: "Worker usage", inOut: "in / out", cache: "cached",
    slots: "Available slots", reviews: "Independent reviews", firstPass: "First pass / accepted",
    peer: "Review", pass: "Passed", changes: "Changes requested", incomplete: "Incomplete", pending: "Pending",
  },
  ru: {
    title: "Парный режим", on: "Пара включена", off: "Пара выключена", enable: "Включить пару", disable: "Выключить пару",
    configure: "Настройки пары", status: "Состояние пары", lead: "Ведущий", worker: "Исполнитель", reviewer: "Ревьюер", model: "Модель",
    variant: "Вариант", default: "По умолчанию для модели", followWorker: "Как у исполнителя", note: "Дополнительные инструкции", select: "Выберите модель",
    limits: "Делегирование и ревью", maxParallel: "Параллельных исполнителей", maxAttempts: "Попыток на ключ задачи",
    maxFixes: "Раундов исправлений на исполнителя", save: "Сохранить", reload: "Обновить", saved: "Настройки пары сохранены",
    loading: "Загрузка настроек пары…", empty: "Нет делегированных задач", unset: "Не настроено", error: "Парный режим",
    hint: "Модель и вариант исполнителя сохраняются сразу для следующего запуска. Запущенные задачи продолжают работу. Остальные изменения сохраните кнопкой внизу.",
    changed: "Для смены ведущего, режима, ревью по умолчанию или инструкций выключите и снова включите пару.",
    nextWorker: "Следующий исполнитель", workerSaved: "Сохранено для следующего запуска", remaining: "осталось исправлений",
    mode: "Делегирование", auto: "Авто", economy: "Экономный", strict: "Строгий",
    defaultReview: "Ревью по умолчанию", reviewLead: "Ведущий", reviewAuto: "Авто (крупные правки)", reviewIndependent: "Независимое",
    adaptiveEffort: "Адаптивное усилие", adaptiveOn: "Medium сначала, high при повторе", adaptiveOff: "Всегда вариант исполнителя",
    systemPrompts: "Системные промпты", viewPrompts: "Показать системные промпты", promptRole: "Роль",
    copyPrompt: "Копировать промпт", copied: "Промпт скопирован", pinnedPrompt: "Активная сессия (закреплено)", savedPrompt: "Предпросмотр настроек",
    chars: "симв.", close: "Закрыть", loadingPrompts: "Загрузка системных промптов…",
    blocked: "Приостановлено", decision: "Нужно решение", scope: "Нужно изменить границы", environment: "Ошибка окружения",
    busy: "Основная сессия занята.", starting: "Запуск", running: "В работе", review: "Исполнитель завершил · ждёт проверки",
    accepted: "Принято ведущим", failed: "Ошибка исполнителя", interrupted: "Прервано",
    queued: "В очереди", checking: "Проверка", verified: "Проверки пройдены", unverified: "Нет проверок", stale: "Проверить заново",
    failedCheck: "Проверка не пройдена", fixes: "исправлений", rootUsage: "Основная сессия", workerUsage: "Расход исполнителей", inOut: "вход / выход", cache: "кэш",
    slots: "Свободно мест", reviews: "Независимые ревью", firstPass: "С первого раза / принято",
    peer: "Ревью", pass: "Пройдено", changes: "Нужны правки", incomplete: "Не завершено", pending: "Ожидается",
  },
}

function rpcFor(ctx, session) {
  return (session?.server.client ?? ctx.client).rpc(Pair)
}

function failure(error) {
  return error?.data?.message ?? error?.message ?? String(error)
}

function usageText(ctx, { cost, tokens }) {
  const usd = Number.isFinite(cost) ? `$${cost.toFixed(4)}` : "—"
  if (!tokens) return usd
  return `${tokens.input} / ${tokens.output} ${ctx.t("inOut")} · ${tokens.cache.read} ${ctx.t("cache")} · ${usd}`
}

function Role({ ctx, role, draft, change, catalog, saving }) {
  const { ui, t } = ctx
  const selected = () => draft()[role].split("#")
  const available = () => catalog.find((item) => item.route === selected()[0])
  const label = (field) => `${t(role)} · ${t(field)}`
  return (
    <ui.SettingsSection title={t(role)}>
      <ui.SettingsRow title={t("model")}>
        <ui.Select label={label("model")} value={selected()[0]} placeholder={selected()[0] || t("select")}
          options={catalog.map((item) => ({ value: item.route, label: `${item.name} (${item.route})` }))}
          onChange={(route) => change(role, route)} disabled={saving()} />
      </ui.SettingsRow>
      <ui.SettingsRow title={t("variant")}>
        <ui.Select label={label("variant")} value={selected()[1] ?? ""} placeholder={selected()[1] || t("default")}
          options={[{ value: "", label: t("default") }, ...(available()?.variants ?? []).map((id) => ({ value: id, label: id }))]}
          onChange={(id) => change(role, `${selected()[0]}${id ? `#${id}` : ""}`)}
          disabled={saving() || !available()} />
      </ui.SettingsRow>
      <ui.SettingsRow title={t("note")}>
        <textarea aria-label={label("note")} style={{ width: "16rem" }} rows="2" maxLength="400"
          value={draft()[`${role}Note`]} disabled={saving()} onInput={(event) => change(`${role}Note`, event.currentTarget.value)} />
      </ui.SettingsRow>
    </ui.SettingsSection>
  )
}

function ReviewerRole({ ctx, draft, change, catalog, saving }) {
  const { ui, t } = ctx
  const raw = () => draft().reviewer ?? ""
  const selected = () => raw() ? raw().split("#") : ["", ""]
  const available = () => catalog.find((item) => item.route === selected()[0])
  const label = (field) => `${t("reviewer")} · ${t(field)}`
  return (
    <ui.SettingsSection title={t("reviewer")}>
      <ui.SettingsRow title={t("model")}>
        <ui.Select label={label("model")} value={selected()[0]} placeholder={selected()[0] || t("followWorker")}
          options={[{ value: "", label: t("followWorker") }, ...catalog.map((item) => ({ value: item.route, label: `${item.name} (${item.route})` }))]}
          onChange={(route) => change("reviewer", route)} disabled={saving()} />
      </ui.SettingsRow>
      <ui.SettingsRow title={t("variant")}>
        <ui.Select label={label("variant")} value={selected()[1] ?? ""} placeholder={selected()[1] || t("default")}
          options={[{ value: "", label: t("default") }, ...(available()?.variants ?? []).map((id) => ({ value: id, label: id }))]}
          onChange={(id) => change("reviewer", selected()[0] ? `${selected()[0]}${id ? `#${id}` : ""}` : "")}
          disabled={saving() || !available()} />
      </ui.SettingsRow>
    </ui.SettingsSection>
  )
}

function PromptInspector({ ctx, data, loading, error, onReload }) {
  const { ui, t } = ctx
  const [role, setRole] = createSignal("lead")
  const text = () => data()?.prompts?.[role()] ?? ""
  const copy = async () => {
    const content = text()
    if (!content) return
    await ctx.system.copy(content)
    ctx.toast.show({ title: t("copied"), variant: "success" })
  }
  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "0.75rem" }}>
      <Show when={error()}><p role="alert">{error()}</p></Show>
      <Show when={loading() && !data()}><p>{t("loadingPrompts")}</p></Show>
      <Show when={data()}>
        <div style={{ display: "flex", "flex-wrap": "wrap", "align-items": "center", "justify-content": "space-between", gap: "0.5rem" }}>
          <div style={{ display: "flex", "align-items": "center", gap: "0.5rem" }}>
            <ui.Select label={t("promptRole")} value={role()}
              options={[
                { value: "lead", label: t("lead") },
                { value: "worker", label: t("worker") },
                { value: "reviewer", label: t("reviewer") },
              ]}
              onChange={(value) => setRole(value)} />
            <span style={{ "font-size": "0.8rem", opacity: 0.75 }}>
              {data().pinned ? t("pinnedPrompt") : t("savedPrompt")} · {text().length} {t("chars")}
            </span>
          </div>
          <div style={{ display: "flex", "align-items": "center", gap: "0.5rem" }}>
            <Show when={onReload}>
              <ui.Button disabled={loading()} onClick={() => void onReload()}>{t("reload")}</ui.Button>
            </Show>
            <ui.Button disabled={!text()} onClick={() => void copy()}>{t("copyPrompt")}</ui.Button>
          </div>
        </div>
        <div style={{ "max-height": "22rem", overflow: "auto" }}>
          <ui.Code content={text()} language="text" />
        </div>
      </Show>
    </div>
  )
}

function PromptDialog({ ctx, session, close }) {
  const { ui, t } = ctx
  const [data, setData] = createSignal(null)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal("")
  const load = async () => {
    setLoading(true)
    setError("")
    try {
      setData(await rpcFor(ctx, session).prompts(session?.id ? { sessionID: session.id } : {}, { location: session?.location }))
    } catch (issue) { setError(failure(issue)) }
    finally { setLoading(false) }
  }
  onMount(() => void load())
  return (
    <ui.Dialog title={t("systemPrompts")} size="x-large"
      footer={<ui.Button onClick={close}>{t("close")}</ui.Button>}>
      <PromptInspector ctx={ctx} data={data} loading={loading} error={error} onReload={load} />
    </ui.Dialog>
  )
}

function Settings({ ctx, session: target, onSaved }) {
  const { ui, t } = ctx
  // Keep the settings editor bound to the workspace from which it was opened.
  const session = target ?? ctx.sessions.current()
  const options = { location: session?.location }
  const [configuration, setConfiguration] = createSignal()
  const [promptData, setPromptData] = createSignal(null)
  const [draft, setDraft] = createSignal(null)
  const [saving, setSaving] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal("")
  const fields = () => draft() ?? configuration()
  const update = (key, value) => {
    if (key === "worker") {
      if (value !== configuration().worker) void save(value)
      return
    }
    setDraft({ ...fields(), [key]: value })
  }

  async function load() {
    setLoading(true)
    setError("")
    try {
      const [cfg, prompts] = await Promise.all([
        rpcFor(ctx, session).settings({}, options),
        rpcFor(ctx, session).prompts(session?.id ? { sessionID: session.id } : {}, options),
      ])
      setConfiguration(cfg)
      setPromptData(prompts)
      setDraft(null)
    } catch (issue) { setError(failure(issue)) }
    finally { setLoading(false) }
  }
  onMount(() => void load())

  async function save(worker) {
    if (saving() || loading()) return
    const { models, ...value } = worker ? configuration() : fields()
    if (worker) value.worker = worker
    setSaving(true)
    setError("")
    try {
      const saved = await rpcFor(ctx, session).save(value, options)
      setConfiguration({ ...saved, models })
      setDraft((prior) => worker && prior ? { ...prior, worker: saved.worker, revision: saved.revision } : null)
      setPromptData(await rpcFor(ctx, session).prompts(session?.id ? { sessionID: session.id } : {}, options))
      onSaved()
      ctx.toast.show({ title: worker ? `${t("workerSaved")}: ${saved.worker}` : t("saved"), variant: "success" })
    } catch (issue) {
      setError(failure(issue))
    } finally { setSaving(false) }
  }

  return (
    <ui.SettingsLayout title={t("title")} description={t("hint")}
      actions={<ui.Button disabled={saving() || loading()} onClick={() => void load()}>{t("reload")}</ui.Button>}>
      <Show when={options.location?.directory}><p>{options.location.directory}</p></Show>
      <Show when={error()}><p role="alert">{error()}</p></Show>
      <Show when={fields()} fallback={<Show when={loading()}><p>{t("loading")}</p></Show>}>
        <For each={["lead", "worker"]}>{(role) =>
          <Role ctx={ctx} role={role} draft={fields} change={update} catalog={fields().models} saving={() => saving() || loading()} />
        }</For>
        <ReviewerRole ctx={ctx} draft={fields} change={update} catalog={fields().models} saving={() => saving() || loading()} />
        <ui.SettingsSection title={t("limits")}>
          <ui.SettingsRow title={t("mode")}>
            <ui.Select label={t("mode")} value={fields().mode ?? "auto"}
              options={["auto", "economy", "strict"].map((value) => ({ value, label: t(value) }))}
              onChange={(mode) => update("mode", mode)} disabled={saving() || loading()} />
          </ui.SettingsRow>
          <ui.SettingsRow title={t("defaultReview")}>
            <ui.Select label={t("defaultReview")} value={fields().defaultReview ?? "lead"}
              options={[
                { value: "lead", label: t("reviewLead") },
                { value: "auto", label: t("reviewAuto") },
                { value: "independent", label: t("reviewIndependent") },
              ]}
              onChange={(defaultReview) => update("defaultReview", defaultReview)} disabled={saving() || loading()} />
          </ui.SettingsRow>
          <ui.SettingsRow title={t("adaptiveEffort")}>
            <ui.Select label={t("adaptiveEffort")} value={String(fields().adaptiveEffort ?? true)}
              options={[
                { value: "true", label: t("adaptiveOn") },
                { value: "false", label: t("adaptiveOff") },
              ]}
              onChange={(value) => update("adaptiveEffort", value === "true")} disabled={saving() || loading()} />
          </ui.SettingsRow>
          <For each={[["maxParallel", 1, 8], ["maxAttempts", 1, 64], ["maxFixes", 0, 10]]}>{([key, min, max]) =>
            <ui.SettingsRow title={t(key)}>
              <input aria-label={t(key)} type="number" min={min} max={max} style={{ width: "5rem" }}
                value={fields()[key]} disabled={saving() || loading()} onInput={(event) => update(key, event.currentTarget.value === "" ? "" : event.currentTarget.valueAsNumber)} />
            </ui.SettingsRow>
          }</For>
          <ui.SettingsRow title={t("save")}>
            <ui.Button disabled={saving() || loading() || !draft() || !fields().lead || !fields().worker ||
              !["maxParallel", "maxAttempts", "maxFixes"].every((key) => Number.isInteger(fields()[key]))}
              onClick={() => void save()}>{t("save")}</ui.Button>
          </ui.SettingsRow>
        </ui.SettingsSection>
        <ui.SettingsSection title={t("systemPrompts")}>
          <div style={{ padding: "0.75rem" }}>
            <PromptInspector ctx={ctx} data={promptData} loading={loading} error={() => ""} />
          </div>
        </ui.SettingsSection>
      </Show>
    </ui.SettingsLayout>
  )
}

export default Plugin.define({
  i18n: words,
  setup(ctx) {
    const [current, setCurrent] = createSignal()
    const [pending, setPending] = createSignal(false)
    let update = async () => {}
    let generation = 0
    let settingsSession
    const configure = () => {
      settingsSession = ctx.sessions.current()
      ctx.layout.settings(ctx.id)
    }
    const openPrompts = (target) => {
      const session = target ?? ctx.sessions.current()
      ctx.dialogs.open((dialog) => <PromptDialog ctx={ctx} session={session} close={dialog.close} />)
    }
    const toast = (error) => ctx.toast.show({ title: ctx.t("error"), description: failure(error), variant: "error" })

    createKeyed(
      () => {
        const session = ctx.sessions.current()
        return session?.location && !session.pending ? `${session.key}\n${session.location.directory}\n${session.background.length}` : undefined
      },
      () => {
        const session = ctx.sessions.current()
        const options = { location: session.location }
        let disposed = false
        let reading = false
        let timer
        setCurrent(undefined)
        const refresh = async (alert = false) => {
          if (reading || disposed || pending()) return
          const revision = generation
          reading = true
          try {
            const view = await rpcFor(ctx, session).status({ sessionID: session.id }, options)
            if (!disposed && generation === revision) setCurrent({ key: session.key, view })
          } catch (error) {
            if (alert && !disposed) toast(error)
          } finally {
            reading = false
            clearTimeout(timer)
            const view = current()?.view
            if (!disposed) timer = setTimeout(refresh, view?.pending || view?.busy ? 3000 : 30000)
          }
        }
        update = refresh
        void refresh()
        onCleanup(() => {
          disposed = true
          clearTimeout(timer)
          update = async () => {}
        })
      },
    )

    async function toggle(session, enabled) {
      if (!session?.location || pending()) return
      setPending(true)
      generation++
      try {
        const view = await rpcFor(ctx, session).setEnabled({ sessionID: session.id, enabled }, { location: session.location })
        if (ctx.sessions.current()?.key === session.key) setCurrent({ key: session.key, view })
      } catch (error) { toast(error) }
      finally {
        setPending(false)
        void update()
      }
    }

    ctx.add(SettingsPage, {
      id: ctx.id,
      get title() { return ctx.t("title") },
      render: () => {
        const session = settingsSession
        settingsSession = undefined
        return <Settings ctx={ctx} session={session} onSaved={() => void update(true)} />
      },
    })
    ctx.add(Command, () => ({
      id: "settings", title: ctx.t("configure"), run: configure,
    }))
    ctx.add(Command, () => ({
      id: "prompts", title: ctx.t("viewPrompts"), run: () => openPrompts(),
    }))
    ctx.add(ComposerPill, {
      id: "pair",
      show({ session }) {
        const value = current()
        if (value?.key !== session.key) return
        const { view } = value
        const actionable = !view.busy && !pending()
        return {
          label: ctx.t(view.enabled ? "on" : "off"),
          tone: view.settingsChanged ? "warning" : view.enabled ? "success" : undefined,
          title: ctx.t("status"),
          rows: [
            { id: "toggle", label: ctx.t(view.enabled ? "disable" : "enable"),
              ...(actionable ? { run: () => void toggle(session, !view.enabled) } : { detail: ctx.t("busy") }) },
            { id: "settings", label: ctx.t("configure"), run: configure },
            { id: "prompts", label: ctx.t("systemPrompts"), run: () => openPrompts(session) },
            { id: "refresh", label: ctx.t("reload"), run: () => void update(true) },
            { id: "mode", label: ctx.t("mode"), detail: ctx.t(view.mode ?? "auto") },
            { id: "lead", label: ctx.t("lead"), detail: view.lead || ctx.t("unset") },
            { id: "worker", label: ctx.t("nextWorker"), detail: view.worker || ctx.t("unset") },
            ...(view.reviewer && view.reviewer !== view.worker ? [{ id: "reviewer", label: ctx.t("reviewer"), detail: view.reviewer }] : []),
            ...(view.stats ? [
              { id: "slots", label: ctx.t("slots"), detail: String(view.slots) },
              { id: "firstPass", label: ctx.t("firstPass"), detail: `${view.stats.firstPass} / ${view.stats.accepted}` },
              { id: "reviews", label: ctx.t("reviews"), detail: String(view.stats.reviews) },
            ] : []),
            ...(view.settingsChanged ? [{ id: "changed", label: ctx.t("changed") }] : []),
            ...(view.usage && view.total ? [
              { id: "rootUsage", label: ctx.t("rootUsage"), detail: usageText(ctx, view.usage.root) },
              { id: "workerUsage", label: `${ctx.t("workerUsage")} (${view.usage.workers.reported}/${view.usage.workers.workers})`, detail: usageText(ctx, view.usage.workers) },
            ] : []),
            ...(!view.tasks.length ? [{ id: "empty", label: ctx.t("empty") }] : []),
            ...view.tasks.map((task) => ({
              id: task.id, label: `${task.key} · ${ctx.t(task.blocker ? "blocked" : task.status)}`,
              detail: [task.worker, task.fixes ? `${task.fixes} ${ctx.t("fixes")}` : "",
                task.status === "review" && task.fixesLeft != null ? `${ctx.t("remaining")}: ${task.fixesLeft}` : "",
                task.peer ? `${ctx.t("peer")}: ${ctx.t(task.peer)}` : "",
                task.blocker ? ctx.t(task.blocker) : task.verification && ["review", "accepted"].includes(task.status)
                  ? ctx.t(task.verification === "failed" ? "failedCheck" : task.verification) : ""].filter(Boolean).join(" · "),
            })),
          ],
        }
      },
    })
  },
})
