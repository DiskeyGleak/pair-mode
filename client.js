window.__ModuleLoader__.load({
  id: '@local/dsh-pair-mode',
  factory(require) {
    const React = require('react');
    const {createElement: h, useEffect, useRef, useState, useCallback, useId} = React;
    const id = '@local/dsh-pair-mode';
    const ns = 'local.pair-mode';
    const maxAppend = 400;
    const limits = {maxParallel: [1, 8], maxDelegations: [1, 64], maxFixRounds: [0, 10]};
    const statuses = ['starting', 'running', 'settled', 'failed', 'interrupted'];
    // These dictionaries are embedded in the loader artifact; keep them in sync with locale/*.json.
    const dictionaries = /* locale:start */ {
      "en": {
        "title": "Pair Mode",
        "settings.intro": "Choose the lead and worker routes, set delegation limits, and review the instructions they receive. These settings apply to Pair Mode only.",
        "settings.loading": "Loading Pair Mode settings…",
        "settings.loadFailed": "Pair Mode settings could not be loaded.",
        "settings.saveFailed": "Pair Mode settings could not be saved. Your edits are still here.",
        "settings.saved": "Saved. To use new routes or extra instructions in an active Pair session, wait until the session and its workers are idle, then turn Pair off and back on.",
        "settings.savedUnverified": "Saved, but the settings view could not be refreshed. Reload the page to confirm.",
        "settings.save": "Save changes",
        "settings.saving": "Saving…",
        "settings.discard": "Discard changes",
        "settings.conflict": "Settings changed elsewhere. Discard these edits to load the latest settings.",
        "settings.routesUnavailable": "No model routes are available. Configure a model provider, then refresh.",
        "settings.unavailableOption": "{value} (unavailable)",
        "settings.provider": "Provider",
        "settings.model": "Model",
        "settings.effort": "Reasoning effort",
        "settings.chooseProvider": "Choose a provider",
        "settings.chooseModel": "Choose a model",
        "settings.chooseEffort": "Choose reasoning effort",
        "settings.noExplicitEffort": "No explicit reasoning effort",
        "settings.invalidRoute": "Choose an available provider, model, and effort (if offered).",
        "settings.limits": "Delegation limits",
        "settings.maxParallel": "Workers at once",
        "settings.maxDelegations": "Delegations per task key",
        "settings.maxFixRounds": "Fix rounds per task",
        "settings.limitRange": "{min}–{max}",
        "settings.kernel": "Built-in prompt",
        "settings.kernelStats": "v{version} · {chars} characters · ≈{tokens} tokens",
        "settings.append": "Extra instructions (optional)",
        "settings.appendCount": "{count} / {max} characters",
        "settings.resetAppend": "Clear extra instructions",
        "smart": "Smart (Lead)",
        "cheap": "Cheap (Worker)",
        "refresh": "Refresh",
        "retry": "Retry",
        "composer.toggle": "Pair",
        "composer.toggleHelp": "Enable or disable Pair Mode for this session",
        "composer.locked": "Wait until the session and its Pair workers are idle.",
        "composer.unavailable": "Pair Mode state could not be refreshed.",
        "composer.toggleFailed": "Pair Mode could not be changed.",
        "composer.route": "{role}: {route}",
        "composer.settingsPath": "Models and effort: Plugins → Installed plugins → Pair Mode.",
        "composer.newerSettings": "New settings are saved. Once the session and its workers are idle, turn Pair off and back on to use them.",
        "tasks.title": "Pair tasks ({count})",
        "tasks.summary": "Delegations: {delegations} · Failures: {failures} · Fix rounds: {fixRounds}",
        "task.starting": "Starting",
        "task.running": "Running",
        "task.settled": "Completed",
        "task.failed": "Failed",
        "task.interrupted": "Interrupted",
        "task.unknown": "Unknown",
        "task.result": "Result"
      },
      "ru": {
        "title": "Парный режим",
        "settings.intro": "Выберите модели ведущего и исполнителя, задайте лимиты делегирования и проверьте инструкции агентов. Эти настройки действуют только в парном режиме.",
        "settings.loading": "Загрузка настроек парного режима…",
        "settings.loadFailed": "Не удалось загрузить настройки парного режима.",
        "settings.saveFailed": "Не удалось сохранить настройки парного режима. Ваши правки не потеряны.",
        "settings.saved": "Сохранено. Чтобы применить новые маршруты или дополнительные инструкции в текущей «Паре», дождитесь завершения хода и задач исполнителей, затем выключите и снова включите «Пару».",
        "settings.savedUnverified": "Сохранено, но не удалось обновить экран настроек. Перезагрузите страницу, чтобы проверить.",
        "settings.save": "Сохранить изменения",
        "settings.saving": "Сохранение…",
        "settings.discard": "Отменить изменения",
        "settings.conflict": "Настройки изменились в другом месте. Отмените свои правки, чтобы загрузить актуальные настройки.",
        "settings.routesUnavailable": "Нет доступных моделей. Настройте провайдера и обновите список.",
        "settings.unavailableOption": "{value} (недоступно)",
        "settings.provider": "Провайдер",
        "settings.model": "Модель",
        "settings.effort": "Уровень рассуждений",
        "settings.chooseProvider": "Выберите провайдера",
        "settings.chooseModel": "Выберите модель",
        "settings.chooseEffort": "Выберите уровень рассуждений",
        "settings.noExplicitEffort": "Нет явного уровня рассуждений",
        "settings.invalidRoute": "Выберите доступного провайдера, модель и уровень рассуждений, если он предусмотрен.",
        "settings.limits": "Лимиты делегирования",
        "settings.maxParallel": "Исполнителей одновременно",
        "settings.maxDelegations": "Делегирований на ключ задачи",
        "settings.maxFixRounds": "Раундов исправлений на задачу",
        "settings.limitRange": "{min}–{max}",
        "settings.kernel": "Встроенный промпт",
        "settings.kernelStats": "v{version} · {chars} симв. · ≈{tokens} токенов",
        "settings.append": "Дополнительные инструкции (необязательно)",
        "settings.appendCount": "{count} / {max} симв.",
        "settings.resetAppend": "Очистить дополнительные инструкции",
        "smart": "Smart (ведущий)",
        "cheap": "Cheap (исполнитель)",
        "refresh": "Обновить",
        "retry": "Повторить",
        "composer.toggle": "Пара",
        "composer.toggleHelp": "Включить или выключить парный режим для этого сеанса",
        "composer.locked": "Дождитесь завершения хода и задач исполнителей.",
        "composer.unavailable": "Не удалось обновить состояние парного режима.",
        "composer.toggleFailed": "Не удалось переключить парный режим.",
        "composer.route": "{role}: {route}",
        "composer.settingsPath": "Модели и уровень рассуждений: Плагины → Установленные плагины → Парный режим.",
        "composer.newerSettings": "Новые настройки сохранены. Дождитесь завершения хода и задач исполнителей, затем выключите и снова включите «Пару».",
        "tasks.title": "Задачи пары ({count})",
        "tasks.summary": "Делегирований: {delegations} · Ошибок: {failures} · Раундов исправлений: {fixRounds}",
        "task.starting": "Запускается",
        "task.running": "В работе",
        "task.settled": "Выполнена",
        "task.failed": "Ошибка",
        "task.interrupted": "Прервана",
        "task.unknown": "Неизвестно",
        "task.result": "Результат"
      }
    } /* locale:end */;

    const border = '1px solid var(--dsw-alias-border-l2)';
    const subtle = {color: 'var(--dsw-alias-label-secondary)', fontSize: 12, margin: 0};
    const section = {borderTop: border, paddingBlock: 16, display: 'grid', gap: 12, minWidth: 0};
    const grid = {display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: 12};
    const wrap = {display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0};
    const panel = {border, borderRadius: 8, padding: 8, minWidth: 0};
    const control = {
      border, borderRadius: 6, background: 'transparent', color: 'inherit',
      padding: '5px 8px', font: 'inherit', maxWidth: '100%', minWidth: 0,
    };
    // Native option popups paint their own surface: an unresolved background
    // token left them white while the inherited label colour stayed light.
    const selectControl = {
      ...control, background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
    };
    const optionStyle = {color: 'var(--dsw-alias-label-primary)', backgroundColor: 'var(--dsw-alias-bg-base)'};
    const active = {background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)'};
    const heading = {fontSize: 14, fontWeight: 600, margin: 0};

    const button = (text, props = {}, emphasized = false) => {
      const {style, ...rest} = props;
      return h('button', {type: 'button', ...rest, style: {
        ...control, ...(emphasized ? active : null), cursor: rest.disabled ? 'default' : 'pointer',
        ...(rest.disabled ? {opacity: 0.6} : null), ...style,
      }}, text);
    };
    const field = (label, node, help, key) => h('label', {key, style: {display: 'grid', alignContent: 'start', gap: 4, minWidth: 0}},
      h('span', null, label), node, help && h('span', {style: subtle}, help));
    const notice = (text, role = 'status') => h('p', {role, style: {...subtle, overflowWrap: 'anywhere',
      ...(role === 'alert' ? {color: 'var(--dsw-alias-state-error-primary)'} : null)}}, text);
    const option = (value, label = value) => h('option', {key: value, value, style: optionStyle}, label);
    const routeLabel = route => typeof route === 'string' ? route
      : [route?.provider, route?.model, route?.effort].filter(Boolean).join(' / ');
    const configKey = config => JSON.stringify([
      ...['smart', 'cheap'].map(role => [config?.[role]?.provider ?? '', config?.[role]?.model ?? '', config?.[role]?.effort ?? '']),
      ...Object.keys(limits).map(key => config?.[key]), config?.smartAppend ?? '', config?.cheapAppend ?? '',
    ]);
    const activeTasks = tasks => tasks.some(task => task.status === 'starting' || task.status === 'running');
    const modelsFor = (routes, provider) => routes.find(group => group.provider === provider)?.models ?? [];
    const modelFor = (routes, route) => route && modelsFor(routes, route.provider).find(model => model.id === route.model);
    const validRoute = (routes, route) => {
      const model = modelFor(routes, route);
      return model && (model.efforts.length ? model.efforts.includes(route.effort) : route.effort === '');
    };
    const routeChanged = (a, b) => Boolean(a && b && ['provider', 'model', 'effort'].some(key => a[key] !== b[key]));

    async function call(ctx, method, payload, signal) {
      const response = await fetch('/api/pair-mode', {
        method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify({method, payload}), ...(signal === undefined ? {} : {signal}),
      });
      if (!response.ok) throw new Error(`Pair Mode request failed (HTTP ${response.status}).`);
      const result = await response.json();
      if (result?.ok !== true) throw new Error(typeof result?.error?.message === 'string' ? result.error.message : 'Pair Mode request failed.');
      return result.value;
    }

    // A read can resolve after a save already applied a newer authoritative
    // snapshot. Every read remembers the mutation epoch it started in; applying a
    // save invalidates older reads, so a late response cannot restore old values.
    // The saved snapshot stays visible when the verification read fails.
    function createSnapshotSync({load, set, alive = () => true}) {
      let epoch = 0;
      let inFlight;
      let queued;
      let current;
      let closed = false;
      function read() {
        if (closed || !alive()) return Promise.resolve(false);
        const token = epoch;
        const controller = new AbortController();
        current = controller;
        const promise = load(controller.signal).then(value => {
          if (!closed && alive() && token === epoch) set({data: value});
          return true;
        }, error => {
          if (!closed && alive() && token === epoch) set(prior => ({...prior, error}));
          return false;
        }).finally(() => {
          if (current === controller) current = undefined;
          if (inFlight?.promise === promise) inFlight = undefined;
        });
        inFlight = {promise};
        return promise;
      }
      return {
        refresh(afterCurrent = false) {
          if (closed) return Promise.resolve(false);
          if (inFlight) {
            if (afterCurrent !== true) return inFlight.promise;
            queued ??= inFlight.promise.then(() => {
              queued = undefined;
              return read();
            });
            return queued;
          }
          return read();
        },
        apply(value) {
          if (closed) return;
          epoch += 1;
          current?.abort();
          if (alive()) set(prior => ({data: {...(prior.data ?? {}), ...value}}));
        },
        close() {
          closed = true;
          current?.abort();
        },
        get epoch() { return epoch; },
      };
    }

    function useStateFromHost(ctx, sessionId) {
      const [snapshot, setSnapshot] = useState({});
      const syncRef = useRef(null);
      const connection = useRef(null);
      useEffect(() => {
        let alive = true;
        const sync = createSnapshotSync({
          load: signal => call(ctx, 'getState', sessionId == null ? {} : {sessionId}, signal),
          set: updater => { if (alive) setSnapshot(updater); },
          alive: () => alive,
        });
        syncRef.current = sync;
        const refresh = afterCurrent => sync.refresh(afterCurrent);
        function sessionRefresh(changed) {
          if (changed === sessionId) refresh(true);
        }
        const invalidate = () => { refresh(true); };
        const events = sessionId == null
          ? ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated'].map(name => ctx.remote.$on(name, invalidate))
          : ['api-session/activity', 'api-session/status', 'api-session/removed'].map(name => ctx.remote.$on(name, sessionRefresh));
        const reconnect = ctx.on('connection/reset', invalidate);
        connection.current = refresh;
        refresh();
        return () => {
          alive = false;
          connection.current = null;
          syncRef.current = null;
          for (const off of events) off();
          reconnect();
          sync.close();
        };
      }, [ctx, sessionId]);
      const refresh = useCallback((afterCurrent = false) => connection.current?.(afterCurrent), []);
      const apply = useCallback(value => syncRef.current?.apply(value), []);
      return {...snapshot, refresh, apply};
    }

    function useSubmit(ctx, method, refresh, apply) {
      const [busy, setBusy] = useState(false);
      const [result, setResult] = useState(null);
      const pending = useRef(null);
      useEffect(() => () => pending.current?.abort(), []);
      async function submit(payload, onSuccess) {
        if (pending.current) return;
        const controller = new AbortController();
        pending.current = controller;
        setResult(null);
        setBusy(true);
        try {
          const value = await call(ctx, method, payload, controller.signal);
          if (!controller.signal.aborted) {
            apply?.(value);
            const refreshed = await refresh(true);
            if (!controller.signal.aborted) {
              onSuccess?.(value);
              setResult({ok: true, stale: refreshed === false});
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            setResult({error});
            refresh(true);
          }
        } finally {
          if (pending.current === controller) pending.current = null;
          if (!controller.signal.aborted) setBusy(false);
        }
      }
      return {busy, result, submit, clear: () => setResult(null)};
    }

    function RoleSettings({role, t, routes, route, prompt, append, onRoute, onAppend}) {
      const countId = useId();
      const models = modelsFor(routes, route.provider);
      const modelInfo = modelFor(routes, route);
      const efforts = modelInfo?.efforts ?? [];
      const select = (value, values, placeholder, onChange, {disabled = false, allowEmpty = false} = {}) => h('select', {
        style: selectControl, value: value || '', disabled, onChange: event => onChange(event.target.value),
      }, h('option', {value: '', disabled: !allowEmpty, style: optionStyle}, placeholder),
      value && !values.includes(value) && h('option', {value, disabled: true, style: optionStyle}, t('settings.unavailableOption', {value})),
      values.map(item => option(item)));
      const headingId = `${countId}-role`;
      return h('section', {style: section, 'aria-labelledby': headingId},
        h('h3', {id: headingId, style: heading}, t(role)),
        h('div', {style: grid},
          field(t('settings.provider'), select(route.provider, routes.map(group => group.provider), t('settings.chooseProvider'), provider => {
            onRoute({provider, model: '', effort: ''});
          })),
          field(t('settings.model'), select(route.model, models.map(model => model.id), t('settings.chooseModel'), model => {
            onRoute({...route, model, effort: ''});
          }, {disabled: models.length === 0})),
          field(t('settings.effort'), select(route.effort, efforts,
            t(!modelInfo ? 'settings.chooseModel' : efforts.length ? 'settings.chooseEffort' : 'settings.noExplicitEffort'),
            effort => onRoute({...route, effort}), {
              disabled: !modelInfo || (efforts.length === 0 && !route.effort),
              allowEmpty: Boolean(modelInfo && efforts.length === 0),
            }))),
        !validRoute(routes, route) && notice(t('settings.invalidRoute')),
        prompt && h('details', {style: panel},
          h('summary', {style: {cursor: 'pointer'}}, t('settings.kernel'), ' · ', t('settings.kernelStats', prompt)),
          h('pre', {tabIndex: 0, style: {...subtle, marginTop: 8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 240, overflow: 'auto'}}, prompt.kernel)),
        field(t('settings.append'), h('textarea', {
          style: {...control, resize: 'vertical'}, rows: 3, maxLength: maxAppend,
          value: append, 'aria-describedby': countId, onChange: event => onAppend(event.target.value),
        })),
        h('div', {style: wrap}, h('span', {id: countId, style: subtle}, t('settings.appendCount', {count: append.length, max: maxAppend})),
          button(t('settings.resetAppend'), {disabled: !append, onClick: () => onAppend('')})));
    }

    function Settings({ctx, t}) {
      const {data, error, refresh, apply} = useStateFromHost(ctx);
      const {busy, result, submit, clear} = useSubmit(ctx, 'saveSettings', refresh, apply);
      const [edit, setEdit] = useState(null);
      const routes = data?.routes ?? [];
      const accepted = data?.config;
      const revision = data?.revision;
      const config = edit?.config ?? accepted;
      const dirty = Boolean(accepted && edit && configKey(config) !== configKey(accepted));
      const conflict = dirty && (edit.base !== configKey(accepted) || edit.baseRevision !== revision);
      const valid = config && Object.entries(limits).every(([key, [min, max]]) => {
        const value = Number(config[key]);
        return config[key] !== '' && Number.isInteger(value) && min <= value && value <= max;
      }) && ['smart', 'cheap'].every(role => validRoute(routes, config[role]));
      function update(key, value) {
        clear();
        setEdit(prior => {
          const next = {...(prior?.config ?? accepted), [key]: value};
          return configKey(next) === configKey(accepted) ? null : {
            base: prior?.base ?? configKey(accepted), baseRevision: prior?.baseRevision ?? revision, config: next,
          };
        });
      }
      function save(event) {
        event.preventDefault();
        if (!dirty || !valid || conflict || busy || error) return;
        const outgoing = {...config, revision: edit.baseRevision ?? revision};
        for (const key of Object.keys(limits)) outgoing[key] = Number(outgoing[key]);
        submit(outgoing, () => setEdit(null));
      }
      return h('section', {style: {display: 'grid', gap: 12, minWidth: 0}},
        h('p', {style: subtle}, t('settings.intro')),
        error ? h('div', {style: wrap}, notice(t('settings.loadFailed'), 'alert'), button(t('retry'), {onClick: refresh}))
          : !accepted && notice(t('settings.loading')),
        accepted && h('form', {onSubmit: save},
          h('fieldset', {disabled: busy, style: {margin: 0, padding: 0, border: 0, minWidth: 0}},
            h('div', {style: {...wrap, marginBottom: 8}},
              button(t('refresh'), {onClick: refresh}),
              routes.length === 0 && notice(t('settings.routesUnavailable'))),
            ['smart', 'cheap'].map(role => h(RoleSettings, {key: role, role, t, routes,
              route: config[role] ?? {}, prompt: data.prompts?.[role], append: config[`${role}Append`] ?? '',
              onRoute: value => update(role, value), onAppend: value => update(`${role}Append`, value),
            })),
            h('section', {style: section}, h('h3', {style: heading}, t('settings.limits')),
              h('div', {style: grid}, Object.entries(limits).map(([key, [min, max]]) => field(t(`settings.${key}`), h('input', {
                style: control, type: 'number', min, max, step: 1, required: true, value: config[key] ?? '',
                onChange: event => update(key, event.target.value === '' ? '' : event.target.valueAsNumber),
              }), t('settings.limitRange', {min, max}), key))))),
          h('div', {style: wrap},
            button(t(busy ? 'settings.saving' : 'settings.save'), {type: 'submit', disabled: busy || !dirty || !valid || conflict || Boolean(error)}, true),
            dirty && button(t('settings.discard'), {disabled: busy, onClick: () => {setEdit(null); clear(); refresh();}})),
          conflict && notice(t('settings.conflict'), 'alert'),
          result?.error && (String(result.error.message).includes('changed elsewhere')
            ? notice(t('settings.conflict'), 'alert')
            : notice(`${t('settings.saveFailed')} ${result.error.message}`, 'alert')),
          result?.ok && !result.stale && notice(t('settings.saved')),
          result?.stale && notice(t('settings.savedUnverified'))));
    }

    function TaskPanel({session, t}) {
      const tasks = session.tasks ?? [];
      if (!tasks.length) return null;
      return h('details', {style: panel},
        h('summary', {style: {cursor: 'pointer'}}, t('tasks.title', {count: tasks.length})),
        session.summary && h('p', {style: {...subtle, marginBlock: 8}}, t('tasks.summary', session.summary)),
        h('ul', {style: {display: 'grid', gap: 6, listStyle: 'none', margin: 0, padding: 0, maxHeight: 240, overflow: 'auto'}},
          tasks.map(task => h('li', {key: task.id, style: {...panel, overflowWrap: 'anywhere'}},
            h('div', {style: wrap}, h('strong', null, task.title),
              h('span', {style: subtle}, t(`task.${statuses.includes(task.status) ? task.status : 'unknown'}`)),
              task.route && h('span', {style: subtle}, task.route === 'cheap' || task.route === 'smart' ? t(task.route) : routeLabel(task.route))),
            typeof task.result === 'string' && task.result && h('details', null,
              h('summary', {style: {...subtle, cursor: 'pointer'}}, t('task.result')),
              h('p', {style: {...subtle, whiteSpace: 'pre-wrap', marginTop: 4}}, task.result))))));
    }

    function Composer({ctx, sessionId, t}) {
      const {data, error, refresh, apply} = useStateFromHost(ctx, sessionId);
      const {busy, result, submit} = useSubmit(ctx, 'setPair', refresh, apply);
      const session = data?.session;
      const enabled = session?.enabled === true;
      const available = session?.available !== false && session != null;
      const canToggle = available && session.canToggle !== false;
      const taskRunning = activeTasks(session?.tasks ?? []);
      const newerSettings = enabled && (['smart', 'cheap'].some(role => routeChanged(session[role], data.config?.[role]))
        || session.promptAdditionsChanged === true);
      useEffect(() => {
        if ((!available && !error) || sessionId == null) return;
        const interval = setInterval(() => {
          if (!document.hidden) refresh();
        }, taskRunning ? 1800 : 6500);
        return () => clearInterval(interval);
      }, [available, error != null, taskRunning, refresh, sessionId]);
      if (!available && !error) return null;
      return h('div', {style: {display: 'grid', gap: 6, fontSize: 12, minWidth: 0}},
        h('div', {style: wrap},
          button(t('composer.toggle'), {
            'aria-pressed': enabled, disabled: busy || !canToggle || Boolean(error),
            title: canToggle ? t('composer.toggleHelp') : t('composer.locked'),
            onClick: () => submit({sessionId, enabled: !enabled}),
          }, enabled),
          enabled && ['smart', 'cheap'].map(role => {
            const route = routeLabel(session[role]);
            return route && h('span', {key: role, title: route, style: {
              ...subtle, border, borderRadius: 6, padding: '3px 6px', minWidth: 0, overflowWrap: 'anywhere',
            }}, t('composer.route', {role: t(role), route}));
          }),
          error && button(t('retry'), {onClick: refresh})),
        available && h('p', {style: {...subtle, margin: 0}}, t('composer.settingsPath')),
        available && !canToggle && notice(t('composer.locked')),
        newerSettings && notice(t('composer.newerSettings')),
        error && notice(t('composer.unavailable'), 'alert'),
        result?.error && notice(`${t('composer.toggleFailed')} ${result.error.message}`, 'alert'),
        Array.isArray(session?.warnings) && session.warnings.map((warning, index) => typeof warning === 'string' && h('p', {key: index, style: subtle}, warning)),
        available && h(TaskPanel, {session, t}));
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, dictionaries), 'pair-mode: dictionaries');
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: id, locale: ns,
        }, props => h(Settings, {...props, ctx})));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id, locale: ns, order: 20,
          inject: sessionId => ({pairSessionId: sessionId}),
        }, ({pairSessionId, t}) => pairSessionId == null ? null : h(Composer, {key: pairSessionId, ctx, sessionId: pairSessionId, t})));
      },
      // Test seam for the stale-read protocol; the Client module loader ignores
      // extra keys on the registered plugin object.
      __test: {createSnapshotSync},
    };
  },
});
