/* Browser entry: deliberately self-contained so installing the bundle needs no build. */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-relay',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const POLL_MS = 2000;
    const OBSERVED_KEY = 'dsh-session-relay.observed-successors';
    const CSS = `
.dsh-session-relay{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:20px}
.dsh-session-relay__status{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-session-relay[data-error=true] .dsh-session-relay__status{color:#c66c6c}
.dsh-session-relay__button{display:inline-flex;align-items:center;justify-content:center;gap:5px;flex:none;font:inherit;line-height:20px;color:inherit;background:transparent;border:0;border-radius:4px;padding:1px 4px;cursor:pointer;white-space:nowrap;-webkit-app-region:no-drag}
.dsh-session-relay__button:hover{color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,#8882)}
.dsh-session-relay__button:focus-visible{outline:2px solid var(--dsw-alias-focus-ring,#6b8bd1);outline-offset:2px}
.dsh-session-relay__button:disabled{opacity:.5;cursor:default}
.dsh-session-relay__dot{width:6px;height:6px;border-radius:50%;background:#888;flex:none}
.dsh-session-relay__dot[data-enabled=true]{background:#59a17a}
.dsh-session-relay[data-prepared=true] .dsh-session-relay__dot[data-enabled=true]{background:#b88a42}
.dsh-session-relay[data-error=true] .dsh-session-relay__dot{background:#c66c6c}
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
          if (!disposed && requestedEpoch === epoch) acceptStatus(status);
        } catch (error) {
          if (!disposed && requestedEpoch === epoch) publish({error: `接力状态暂不可用：${error.message ?? String(error)}`});
        } finally {
          if (!disposed) pollTimer = setTimeout(poll, POLL_MS);
        }
      }
      const controller = {
        getSnapshot: () => view,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async control(action, sessionId) {
          if (disposed || view.busy) return;
          epoch += 1;
          publish({busy: true});
          try {
            const status = await request('control', {
              method: 'POST', headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({action, ...(sessionId ? {sessionId} : {})})
            });
            if (!disposed) acceptStatus(status);
          } catch (error) {
            publish({error: `接力操作未完成：${error.message ?? String(error)}`});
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

    return {apply, inject: ['slots', 'sessions', 'uiWorkspace', 'layout', 'connection']};
  }
});
