/* Browser entry: deliberately self-contained so installing the bundle needs no build. */
window.__ModuleLoader__.load({
  id: 'dsh-session-relay',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const POLL_MS = 2000;
    const OBSERVED_KEY = 'dsh-session-relay.observed-successors';
    const CSS = `
.dsh-session-relay{display:inline-flex;flex-wrap:wrap;align-items:center;gap:2px 6px;min-width:0;max-width:100%;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px}
.dsh-session-relay__status{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-session-relay[data-error=true] .dsh-session-relay__status{color:var(--dsw-alias-state-error-primary)}
.dsh-session-relay__button{display:inline-flex;align-items:center;justify-content:center;gap:5px;flex:none;font:inherit;line-height:20px;color:inherit;background:transparent;border:0;border-radius:4px;padding:1px 4px;cursor:pointer;white-space:nowrap;-webkit-app-region:no-drag}
.dsh-session-relay__button:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}
.dsh-session-relay__button:focus-visible,.dsr-models input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsh-session-relay__button:disabled{opacity:.5;cursor:default}
.dsh-session-relay__dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
.dsh-session-relay__dot[data-enabled=true]{background:var(--dsw-alias-state-success-primary)}
.dsh-session-relay[data-prepared=true] .dsh-session-relay__dot[data-enabled=true]{background:var(--dsw-alias-state-warn-primary)}
.dsh-session-relay[data-error=true] .dsh-session-relay__dot{background:var(--dsw-alias-state-error-primary)}
.dsr-models{box-sizing:border-box;width:min(500px,94vw);max-height:85dvh;overflow:auto;margin:auto;padding:18px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-overlay);font:inherit;font-size:14px;line-height:1.5;white-space:normal;text-align:left;overflow-wrap:anywhere;-webkit-app-region:no-drag}
.dsr-models::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent)}
.dsr-models header{display:flex;align-items:center;justify-content:space-between;gap:10px}
.dsr-models strong{font-size:16px}
.dsr-models p{margin:6px 0 12px;color:var(--dsw-alias-label-secondary);font-size:13px}
.dsr-models button{min-height:32px;padding:4px 8px;border-radius:7px;color:var(--dsw-alias-label-secondary)}
.dsr-models button:disabled{opacity:.5;cursor:default}
.dsr-models .dsr-tools{display:flex;align-items:center;gap:8px;margin-bottom:10px}
.dsr-models .dsr-tools input{font:inherit;flex:1;min-width:0;background:var(--dsw-alias-bg-base);color:inherit;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:7px 10px}
.dsr-models .dsr-list{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;max-height:46dvh;overflow:auto;padding:2px 12px}
.dsr-models .dsr-group{padding:6px 0}
.dsr-models .dsr-group + .dsr-group{border-top:1px solid var(--dsw-alias-border-l1)}
.dsr-models .dsr-group-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:4px 0;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dsr-models .dsr-option{display:flex;align-items:flex-start;gap:8px;padding:5px 0;cursor:pointer}
.dsr-models .dsr-option input{flex:none;margin:3px 0 0;accent-color:var(--dsw-alias-brand-primary)}
.dsr-models .dsr-option-text{display:flex;flex-direction:column;gap:1px;min-width:0}
.dsr-models .dsr-option-name{color:var(--dsw-alias-label-primary)}
.dsr-models .dsr-option-id{font-size:12px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsr-models .dsr-note{font-size:13px;min-height:20px;margin-top:8px;color:var(--dsw-alias-label-secondary)}
.dsr-models .dsr-note[role=alert]{color:var(--dsw-alias-state-error-primary)}
`;

    function isSent(record) {
      return record?.phase === 'sent' && typeof record.successorId === 'string' && record.successorId.length > 0;
    }

    function latestRelay(status) {
      const records = (status?.records ?? []).filter(isSent);
      const sources = new Set(records.map(record => record.sessionId));
      return records.filter(record => !sources.has(record.successorId))
        .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))[0];
    }

    function readObserved() {
      try {
        const values = JSON.parse(sessionStorage.getItem(OBSERVED_KEY) ?? '[]');
        return new Set(Array.isArray(values) ? values.filter(value => typeof value === 'string') : []);
      } catch { return new Set(); }
    }

    function createController(ctx) {
      let view = {status: null, error: null, busy: false};
      let disposed = false;
      let pollTimer;
      let epoch = 0;
      let initialized = false;
      let pendingOpen;
      let refreshInFlight;
      let navigationVersion = 0;
      let manualOpenVersion = 0;
      const listeners = new Set();
      const requests = new Set();
      const observed = readObserved();
      const stopWatching = [];
      const publish = patch => {
        if (disposed) return;
        view = {...view, ...patch};
        for (const listener of listeners) listener();
      };
      function remember(key) {
        observed.add(key);
        while (observed.size > 200) observed.delete(observed.values().next().value);
        try { sessionStorage.setItem(OBSERVED_KEY, JSON.stringify([...observed])); } catch {}
      }
      function currentId() {
        const list = ctx.sessions.list.getSnapshot();
        if (list.phase !== 'ready') return undefined;
        const selected = ctx.uiWorkspace.selection.getSnapshot().sessionId;
        if (selected && (list.byId[selected]?.retainedBy?.mainView ?? 0) > 0) return selected;
        return list.ids.find(id => (list.byId[id]?.retainedBy?.mainView ?? 0) > 0);
      }
      function viewing(id) {
        return currentId() === id && ctx.layout.panelInfo.getSnapshot().activePanelId === null;
      }
      function listed(target) {
        const list = ctx.sessions.list.getSnapshot();
        return list.phase === 'ready' && list.ids.includes(target) && Boolean(list.byId[target]);
      }
      function refreshCatalog() {
        if (!refreshInFlight) {
          // Defer invocation so synchronous list notifications also share this pull.
          refreshInFlight = Promise.resolve().then(() => {
            if (!disposed) return ctx.sessions.refresh();
          }).finally(() => { refreshInFlight = undefined; });
        }
        return refreshInFlight;
      }
      function tryPendingOpen() {
        if (!pendingOpen || disposed) return;
        const pending = pendingOpen;
        const {source, target} = pending;
        if (!viewing(source)) { pendingOpen = undefined; return; }
        if (!listed(target)) {
          if (!pending.refreshRequested && (pending.refreshAttempts ?? 0) < 3) {
            pending.refreshRequested = true;
            pending.refreshAttempts = (pending.refreshAttempts ?? 0) + 1;
            void refreshCatalog().then(() => {
              if (pendingOpen !== pending || disposed) return;
              if (!listed(target)) publish({error: pending.refreshAttempts < 3
                ? '接力会话尚未出现在列表中，将自动重试；也可点击打开接力会话。'
                : '接力会话尚未出现在列表中，请点击打开接力会话重试。'});
              tryPendingOpen();
            }).catch(error => publish({error: `刷新接力会话列表失败：${error.message ?? String(error)}`}));
          }
          return;
        }
        // Consume before navigation: its synchronous store notifications must not re-enter.
        pendingOpen = undefined;
        try { ctx.uiWorkspace.openSession(target); publish({error: null}); }
        catch (error) { publish({error: `打开接力会话失败：${error.message ?? String(error)}`}); }
      }
      function acceptStatus(status) {
        if (!status || typeof status.enabled !== 'boolean' || !Array.isArray(status.records)) throw new Error('状态响应格式无效');
        publish({status, error: null});
        for (const record of status.records) {
          if (!isSent(record)) continue;
          const key = `${record.sessionId}\n${record.successorId}`;
          if (observed.has(key)) continue;
          remember(key);
          // Initial history and visits to an old conversation never force navigation.
          if (initialized && status.enabled && viewing(record.sessionId)) pendingOpen = {source: record.sessionId, target: record.successorId};
        }
        initialized = true;
        if (!status.enabled) pendingOpen = undefined;
        if (pendingOpen) pendingOpen.refreshRequested = false;
        tryPendingOpen();
      }
      async function request(path, init = {}) {
        const controller = new AbortController();
        requests.add(controller);
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
          // Connection chooses the desktop RPC carrier or the authenticated Web bridge.
          // A desktop page may have no usable HTTP origin or transport.fetch at all.
          const args = path === 'control' ? {command: JSON.parse(init.body)} : {};
          const result = await ctx.connection.rpc.call('/api', `sessionRelayRemote/${path}`, {args}, controller.signal);
          if (result?.ok !== true) throw new Error(result?.error?.message ?? '接力服务未返回有效结果');
          return result.value;
        } finally {
          clearTimeout(timeout);
          requests.delete(controller);
        }
      }
      async function poll() {
        const requestedEpoch = epoch;
        try {
          const status = await request('status');
          if (!disposed && !view.busy && requestedEpoch === epoch) acceptStatus(status);
        } catch (error) {
          if (!disposed && requestedEpoch === epoch) publish({error: `接力状态暂不可用：${error.message ?? String(error)}`});
        } finally {
          if (!disposed) pollTimer = setTimeout(poll, POLL_MS);
        }
      }
      const controller = {
        getSnapshot: () => view,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async control(action, sessionId, value) {
          if (disposed || view.busy) return {error: '接力服务忙，请稍后重试'};
          epoch += 1;
          publish({busy: true});
          try {
            const command = {action, ...(sessionId ? {sessionId} : {}),
              ...(typeof value === 'string' ? {model: value} : Array.isArray(value) ? {models: value} : {})};
            const status = await request('control', {
              method: 'POST', headers: {'Content-Type': 'application/json'},
              body: JSON.stringify(command)
            });
            if (!disposed) acceptStatus(status);
            return {status};
          } catch (error) {
            const message = `接力操作未完成：${error.message ?? String(error)}`;
            if (value === undefined) publish({error: message});
            return {error: message};
          } finally { epoch += 1; publish({busy: false}); }
        },
        async open(target) {
          if (disposed) return;
          const attempt = ++manualOpenVersion;
          const navigation = navigationVersion;
          pendingOpen = undefined;
          try {
            if (!listed(target)) await refreshCatalog();
            if (disposed || attempt !== manualOpenVersion || navigation !== navigationVersion) return;
            if (!listed(target)) throw new Error('会话列表尚未包含目标，请稍后再试');
            ctx.uiWorkspace.openSession(target);
            publish({error: null});
          } catch (error) {
            if (!disposed && attempt === manualOpenVersion && navigation === navigationVersion) {
              publish({error: `打开接力会话失败：${error.message ?? String(error)}`});
            }
          }
        },
        start() {
          const navigationChanged = () => { navigationVersion += 1; tryPendingOpen(); };
          stopWatching.push(ctx.sessions.list.subscribe(tryPendingOpen));
          stopWatching.push(ctx.uiWorkspace.selection.subscribe(navigationChanged));
          stopWatching.push(ctx.layout.panelInfo.subscribe(navigationChanged));
          void poll();
        },
        dispose() {
          disposed = true;
          clearTimeout(pollTimer);
          pendingOpen = undefined;
          for (const stop of stopWatching) stop();
          for (const request of requests) request.abort();
          listeners.clear();
        }
      };
      return controller;
    }

    function useRelay(controller) {
      return React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
    }

    function phaseText(record) {
      const phases = {watching: '监测中', prepared: '交接已准备', waiting: '等待当前工作收尾', creating: '正在创建接力会话', sent: '已接力至新会话', error: '接力遇到问题'};
      return phases[record.phase] ?? record.phase ?? '监测中';
    }

    function statusText(record, status) {
      if (!record) return '当前会话未纳入自动接力';
      const count = Number.isFinite(record.attempts) ? record.attempts : 0;
      return `${count} 次模型回复 · ${phaseText(record)}${!status.enabled ? ' · 自动接力已暂停' : ''}`;
    }

    function apply(ctx) {
      const controller = createController(ctx);
      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.dshSessionRelay = '';
        style.textContent = CSS;
        document.head.appendChild(style);
        controller.start();
        return () => { controller.dispose(); style.remove(); };
      }, 'session-relay: browser status polling');

      function ModelManager({status, busy}) {
        const dialog = React.useRef(null);
        const [query, setQuery] = React.useState('');
        const [notice, setNotice] = React.useState(null);
        const en = ctx.locale.getLocale().active.startsWith('en');
        const t = (zh, english) => en ? english : zh;
        const catalog = Array.isArray(status?.catalog) ? status.catalog : [];
        const models = Array.isArray(status?.models) ? status.models : [];
        const all = status?.allModels === true;
        // Without a saved list the plugin matches every model, so every checkbox starts checked.
        const effective = all ? [...new Set(catalog.map(item => item.model))] : models;
        const checked = new Set(effective);
        const groups = [];
        for (const item of catalog) {
          let group = groups.at(-1);
          if (group?.id !== item.provider) groups.push(group = {id: item.provider, name: item.providerName || item.provider, items: []});
          group.items.push(item);
        }
        const extras = effective.filter(id => !catalog.some(item => item.model === id));
        const needle = query.trim().toLowerCase();
        const visible = items => items.filter(item => !needle || [item.name, item.model, item.provider, item.providerName]
          .some(value => String(value ?? '').toLowerCase().includes(needle)));
        const title = t('接力模型', 'Relay models');
        const button = (label, onClick, props = {}) => h('button', {type: 'button', className: 'dsh-session-relay__button', onClick, ...props}, label);
        async function save(next) {
          if (busy) return;
          setNotice(null);
          const result = await controller.control('setModels', undefined, next);
          if (result.error) return setNotice({error: true, text: result.error});
          setNotice({text: t('已保存', 'Saved')});
        }
        function toggle(id) {
          void save(checked.has(id) ? effective.filter(item => item !== id) : [...effective, id]);
        }
        function option(item) {
          return h('label', {key: `${item.provider}\n${item.model}`, className: 'dsr-option'},
            h('input', {type: 'checkbox', checked: checked.has(item.model), disabled: busy, onChange: () => toggle(item.model)}),
            h('span', {className: 'dsr-option-text'},
              h('span', {className: 'dsr-option-name'}, item.name ?? item.model),
              item.name && item.name !== item.model ? h('span', {className: 'dsr-option-id'}, `${item.provider} · ${item.model}`) : null));
        }
        function extra(id) {
          return h('label', {key: `extra\n${id}`, className: 'dsr-option'},
            h('input', {type: 'checkbox', checked: true, disabled: busy, onChange: () => toggle(id)}),
            h('span', {className: 'dsr-option-text'},
              h('span', {className: 'dsr-option-name'}, id),
              h('span', {className: 'dsr-option-id'}, t('不在当前模型列表', 'Not in the current model list'))));
        }
        return h(React.Fragment, null,
          button(title, () => {setNotice(null); dialog.current.showModal();}, {
            disabled: !Array.isArray(status?.models), 'aria-haspopup': 'dialog',
            title: t('勾选参与自动接力的模型', 'Choose which models relay automatically')}),
          h('dialog', {ref: dialog, className: 'dsr-models', 'aria-label': title,
            onKeyDown: event => event.stopPropagation(), onClick: event => event.stopPropagation()},
            h('header', null, h('strong', null, `${title} · ${effective.length}${catalog.length ? `/${catalog.length}` : ''}`),
              button(t('关闭', 'Close'), () => dialog.current.close())),
            h('p', null, t('勾选的模型才会触发自动接力；全部取消后不再开始新接力。', 'Only checked models relay automatically. Uncheck everything to stop new relays.'),
              h('br'), t('修改对所有会话生效，DSH 全局模型不变。', 'Applies to all sessions; DSH models stay unchanged.')),
            h('div', {className: 'dsr-tools'},
              h('input', {type: 'search', value: query, readOnly: busy, spellCheck: false, autoComplete: 'off',
                'aria-label': t('搜索模型', 'Search models'), placeholder: t('搜索模型或提供方', 'Search models or providers'),
                onChange: event => setQuery(event.target.value)}),
              button(t('全选', 'All'), () => save([...new Set([...effective, ...catalog.map(item => item.model)])]), {disabled: busy || !catalog.length}),
              button(t('清空', 'None'), () => save([]), {disabled: busy || !effective.length})),
            h('div', {className: 'dsr-list'},
              status?.catalogReady ? null : h('p', {className: 'dsr-note'}, t('正在读取宿主模型列表…', 'Loading the host model list…')),
              status?.catalogReady && !catalog.length && status?.catalogError
                ? h('p', {className: 'dsr-note', role: 'alert'}, t(`读取宿主模型列表失败：${status.catalogError}`, `Could not read the host model list: ${status.catalogError}`)) : null,
              status?.catalogReady && !catalog.length && !status?.catalogError && !extras.length
                ? h('p', {className: 'dsr-note'}, t('宿主尚未提供可接力的模型。', 'The host exposes no relayable models yet.')) : null,
              groups.map(group => {
                const items = visible(group.items);
                return items.length ? h('div', {key: group.id, className: 'dsr-group'},
                  h('div', {className: 'dsr-group-head'}, h('span', null, group.name),
                    h('span', null, `${group.items.filter(item => checked.has(item.model)).length}/${group.items.length}`)),
                  items.map(option)) : null;
              }),
              extras.length ? h('div', {key: 'extras', className: 'dsr-group'},
                h('div', {className: 'dsr-group-head'}, h('span', null, t('已选但不在当前列表', 'Selected, not in the current list'))),
                extras.map(extra)) : null),
            h('div', {className: 'dsr-note', role: notice?.error ? 'alert' : 'status'},
              busy ? t('正在保存…', 'Saving…') : notice?.text)));
      }

      function ComposerStatus({sessionId}) {
        const {status, error, busy} = useRelay(controller);
        const record = status?.records.find(item => item.sessionId === sessionId);
        const enabled = status?.enabled ?? false;
        const prepareAt = status?.prepareAt ?? 85;
        const rolloverAt = status?.rolloverAt ?? 90;
        const problem = error ?? record?.error;
        const detail = `${prepareAt} 次准备交接 · ${rolloverAt} 次接力${record?.prepared ? ' · 交接文件已保存' : ''}`;
        const description = [status ? statusText(record, status) : '正在读取状态', problem, detail, record?.handoffPath].filter(Boolean).join('；');
        const count = Number.isFinite(record?.attempts) ? record.attempts : 0;
        const summary = problem ?? (!status ? '正在读取状态' : record ? `${count}/${rolloverAt} · ${enabled ? phaseText(record) : '已暂停'}` : enabled ? '当前会话未纳入' : '已暂停');
        const currentRelay = isSent(record);
        const recent = currentRelay ? record : latestRelay(status);
        return h('div', {
          className: 'dsh-session-relay', 'data-prepared': record?.prepared === true,
          'data-error': Boolean(problem), 'data-session-id': sessionId
        },
          h('button', {
            type: 'button', className: 'dsh-session-relay__button', disabled: busy || !status,
            'aria-label': enabled ? '暂停自动接力' : '启用自动接力', 'aria-pressed': enabled,
            onClick: () => { void controller.control(enabled ? 'disable' : 'enable'); },
            title: `切换所有会话的自动接力；${detail}`
          }, h('span', {className: 'dsh-session-relay__dot', 'data-enabled': enabled, 'aria-hidden': true}),
          `自动接力 · ${status ? enabled ? '开' : '关' : '…'}`),
          h(ModelManager, {status, busy}),
          h('span', {
            className: 'dsh-session-relay__status', role: 'status', 'aria-live': 'polite',
            'aria-label': description, title: description
          }, summary),
          record?.phase === 'error' ? h('button', {
            type: 'button', className: 'dsh-session-relay__button', disabled: busy || !enabled,
            onClick: () => { void controller.control('retry', sessionId); }
          }, '重试接力') : null,
          recent ? h('button', {
            type: 'button', className: 'dsh-session-relay__button',
            'aria-label': currentRelay ? '打开接力会话' : '打开最近接力会话',
            title: `打开${currentRelay ? '' : '最近'}接力会话：${recent.successorId}`,
            onClick: () => { void controller.open(recent.successorId); }
          }, currentRelay ? '打开接力会话 ↗' : '打开最近接力 ↗') : null);
      }

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'dsh-session-relay', order: -20
      }, ComposerStatus));
    }

    return {apply, inject: ['slots', 'sessions', 'uiWorkspace', 'layout', 'connection', 'locale']};
  }
});
