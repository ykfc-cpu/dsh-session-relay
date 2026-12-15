import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {setImmediate as nextTurn} from 'node:timers/promises';

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
const OBSERVED_KEY = 'dsh-session-relay.observed-successors';
const OLD = 'session-old', NEW = 'session-new', OTHER = 'session-other';
const record = (phase = 'watching', extra = {}) => ({sessionId: OLD, successorId: NEW, phase, attempts: 90, ...extra});
const status = (phase = 'watching', extra = {}) => ({enabled: true, prepareAt: 85, rolloverAt: 90, records: [record(phase)], ...extra});

function store(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    set(next) {value = next; for (const listener of [...listeners]) listener();},
    get size() {return listeners.size;},
  };
}
function catalog(selected = OLD, ids = [OLD, NEW, OTHER]) {
  return {phase: 'ready', ids, byId: Object.fromEntries(ids.map(id => [id, {id, retainedBy: {mainView: id === selected ? 1 : 0}}]))};
}
function nodes(tree) {
  if (tree === null || tree === undefined || typeof tree !== 'object') return [];
  return [tree, ...(tree.props?.children ?? []).flatMap(nodes)];
}
function text(tree) {
  if (tree === null || tree === undefined || typeof tree === 'boolean') return '';
  if (typeof tree !== 'object') return String(tree);
  return (tree.props?.children ?? []).map(text).join('');
}
function button(tree, label) {
  const found = nodes(tree).find(node => node.type === 'button' && (text(node).includes(label) || node.props['aria-label']?.includes(label)));
  assert.ok(found, `missing button ${label}; rendered text: ${text(tree)}`);
  return found;
}

function fixture(t, options = {}) {
  const timers = new Map(), calls = [], opened = [], styles = [], slots = new Map(), effects = [], subscriptions = [];
  const storage = options.storage ?? new Map();
  const list = store(catalog(options.selected ?? OLD, options.ids ?? [OLD, NEW, OTHER]));
  const selection = store({sessionId: options.selected ?? OLD});
  const panel = store({activePanelId: options.panel ?? null});
  let timerId = 0, disposed = false, loaded;
  function request(url, init) {
    let resolve, reject;
    const promise = new Promise((yes, no) => {resolve = yes; reject = no;});
    const call = {url: String(url), init, resolve, reject, settled: false};
    calls.push(call);
    init.signal.addEventListener('abort', () => {
      if (call.settled) return;
      call.settled = true;
      const error = new Error('Request aborted'); error.name = 'AbortError'; reject(error);
    }, {once: true});
    return promise;
  }
  function select(id) {
    selection.set({sessionId: id});
    const before = list.getSnapshot();
    list.set(catalog(id, before.ids));
  }
  const react = {
    createElement(type, props, ...children) {return {type, props: {...props, children: children.flat()}};},
    Fragment: Symbol('Fragment'),
    useRef(initial) {return {current: initial};},
    useState(initial) {return [initial, () => {}];},
    useSyncExternalStore(subscribe, getSnapshot) {subscriptions.push(subscribe(() => {})); return getSnapshot();},
  };
  const refreshes = [];
  const ctx = {
    connection: {rpc: {call(channel, endpoint, payload, signal) {
      assert.equal(channel, '/api');
      const promise = request(endpoint, {signal});
      calls.at(-1).payload = payload;
      return promise;
    }}},
    sessions: {list, refresh() {
      refreshes.push(true);
      return options.refresh?.({list, selection});
    }},
    uiWorkspace: {selection, openSession(id) {opened.push(id); select(id);}},
    layout: {panelInfo: panel},
    locale: {getLocale: () => ({active: 'zh-CN'})},
    effect(start) {const stop = start(); if (typeof stop === 'function') effects.push(stop);},
    slots: {
      inject(name, start) {assert.equal(name, 'conversation.composer.dock'); return start();},
      register(definition, component) {slots.set(definition.name, {definition, component}); return () => slots.delete(definition.name);},
    },
  };
  const document = {
    baseURI: 'dsh-app://desktop/',
    createElement(type) {
      assert.equal(type, 'style');
      const element = {dataset: {}, textContent: '', remove() {const index = styles.indexOf(element); if (index >= 0) styles.splice(index, 1);}};
      return element;
    },
    head: {appendChild(element) {styles.push(element);}},
  };
  const sandbox = {
    document, URL, AbortController,
    sessionStorage: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value)},
    setTimeout(fn, delay) {const id = ++timerId; timers.set(id, {fn, delay}); return id;},
    clearTimeout(id) {timers.delete(id);},
    fetch() { assert.fail('desktop RPC must never fall back to page fetch'); },
    __DSH_TRANSPORT__: {rpc: ctx.connection.rpc},
    window: {__ModuleLoader__: {load(definition) {
      assert.equal(definition.id, 'dsh-session-relay');
      loaded = definition.factory(name => {assert.equal(name, 'react'); return react;});
    }}},
  };
  runInNewContext(source, sandbox, {filename: 'dsh-session-relay/lib/client.js'});
  assert.equal(typeof loaded.apply, 'function');
  loaded.apply(ctx);
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const cleanup of effects.reverse()) cleanup();
    for (const stop of subscriptions) stop();
  }
  t.after(dispose);
  async function answer(index, body, response = {}) {
    const call = calls[index];
    assert.ok(call, `request ${index} does not exist`);
    assert.equal(call.settled, false, `request ${index} was already settled`);
    call.settled = true;
    call.resolve({ok: true, value: body, ...response});
    await nextTurn();
  }
  function poll() {
    const entry = [...timers].find(([, timer]) => timer.delay === 2000);
    assert.ok(entry, 'poll timer must be scheduled');
    timers.delete(entry[0]);
    entry[1].fn();
    return calls.length - 1;
  }
  return {
    calls, opened, styles, slots, storage, list, selection, panel, timers, select, answer, poll, dispose, refreshes,
    footer: (id = OLD) => slots.get('conversation.composer.dock').component({sessionId: id}),
    toggle: () => button(slots.get('conversation.composer.dock').component({sessionId: OLD}), '自动接力'),
  };
}

test('self-contained entry reads status through public RPC on a desktop origin without Fetch', async t => {
  const f = fixture(t);
  assert.equal(f.slots.size, 1);
  assert.equal(f.slots.get('conversation.composer.dock').definition.order, -20);
  assert.equal(f.slots.has('conversation.input.dock'), false, 'no panel above the input');
  assert.equal(f.slots.has('sidebar.footer.action'), false, 'no duplicate sidebar controls');
  assert.equal(f.styles.length, 1);
  assert.equal(f.calls[0].url, 'sessionRelayRemote/status');
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[0].payload)), {args: {}});
  assert.ok(f.calls[0].init.signal instanceof AbortSignal);
  assert.match(text(f.footer()), /正在读取状态/);
  await f.answer(0, status('prepared', {records: [record('prepared', {prepared: true, handoffPath: 'C:/relay/source.md'})]}));
  const footer = f.footer();
  assert.match(text(footer), /自动接力 · 开.*90\/90 · 交接已准备/);
  assert.doesNotMatch(text(footer), /次准备交接|交接文件已保存/, 'details stay in the tooltip');
  assert.equal(footer.props['data-prepared'], true);
  const summary = nodes(footer).find(node => node.props.role === 'status');
  assert.match(summary.props.title, /90 次模型回复.*85 次准备交接 · 90 次接力 · 交接文件已保存.*C:\/relay\/source.md/);
  assert.equal(summary.props['aria-label'], summary.props.title);
});

test('模型弹窗读取全部模型并按提供方分组，勾选后整体提交 setModels', async t => {
  const f = fixture(t);
  const state = status('watching', {
    models: ['xingchi/gpt-6.1-sol'], catalogReady: true,
    catalog: [
      {provider: 'magpie-responses', providerName: 'Magpie', model: 'xingchi/gpt-6.1-sol', name: 'GPT-6.1 Sol'},
      {provider: 'magpie-responses', providerName: 'Magpie', model: 'xingchi/gpt-6.3-astra', name: 'GPT-6.3 Astra'},
      {provider: 'wbhub', providerName: 'wbhub', model: 'cn:kimi-k3-1', name: 'Kimi-K3'},
    ],
  });
  await f.answer(0, state);
  const manager = nodes(f.footer()).find(node => typeof node.type === 'function');
  assert.ok(manager, 'composer must render the model manager component');
  const tree = manager.type(manager.props);
  const boxes = nodes(tree).filter(node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(boxes.length, 3, 'every host model gets a checkbox');
  assert.deepEqual(boxes.map(box => box.props.checked), [true, false, false]);
  assert.match(text(tree), /Magpie/);
  assert.match(text(tree), /wbhub/);
  assert.match(text(tree), /GPT-6.3 Astra/);
  boxes[1].props.onChange();
  assert.equal(f.calls[1].url, 'sessionRelayRemote/control');
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[1].payload)), {args: {command: {
    action: 'setModels', models: ['xingchi/gpt-6.1-sol', 'xingchi/gpt-6.3-astra']}}});
  await f.answer(1, {...state, models: ['xingchi/gpt-6.1-sol', 'xingchi/gpt-6.3-astra']});
});

test('模型目录未就绪时显示加载中，失败后显示错误而不是一直加载', async t => {
  const f = fixture(t);
  await f.answer(0, status('watching', {models: [], catalog: []}));
  let manager = nodes(f.footer()).find(node => typeof node.type === 'function');
  assert.match(text(manager.type(manager.props)), /正在读取宿主模型列表/);

  await f.answer(f.poll(), status('watching', {models: [], catalog: [], catalogReady: true, catalogError: '模型库尚未就绪'}));
  manager = nodes(f.footer()).find(node => typeof node.type === 'function');
  const tree = manager.type(manager.props);
  assert.doesNotMatch(text(tree), /正在读取宿主模型列表/);
  assert.match(text(tree), /读取宿主模型列表失败：模型库尚未就绪/);
});

test('auto-navigation happens once for a newly sent relay while the source is the main view', async t => {
  const f = fixture(t);
  await f.answer(0, status('waiting'));
  assert.deepEqual(f.opened, []);
  await f.answer(f.poll(), status('sent'));
  assert.deepEqual(f.opened, [NEW]);
  assert.equal(f.selection.getSnapshot().sessionId, NEW);
  await f.answer(f.poll(), status('sent'));
  f.select(OLD);
  await f.answer(f.poll(), status('sent'));
  assert.deepEqual(f.opened, [NEW], 'returning to the old conversation must not trigger another jump');
});

test('a relay for another conversation never steals the currently selected session', async t => {
  const f = fixture(t, {selected: OTHER});
  await f.answer(0, status('waiting'));
  await f.answer(f.poll(), status('sent'));
  assert.deepEqual(f.opened, []);
  assert.equal(f.selection.getSnapshot().sessionId, OTHER);
  f.select(OLD);
  assert.deepEqual(f.opened, [], 'visiting historical source later remains manual');
  button(f.footer(), '打开接力会话').props.onClick();
  assert.deepEqual(f.opened, [NEW]);
});

test('an active workspace panel suppresses navigation even while its source is selected', async t => {
  const f = fixture(t, {panel: 'file-preview'});
  await f.answer(0, status('waiting'));
  await f.answer(f.poll(), status('sent'));
  assert.deepEqual(f.opened, []);
  f.panel.set({activePanelId: null});
  assert.deepEqual(f.opened, [], 'closing the panel must not replay an observed transition');
  button(f.footer(), '打开接力会话').props.onClick();
  assert.deepEqual(f.opened, [NEW]);
});

test('navigation waits for the successor catalog row and does not reenter on synchronous store updates', async t => {
  const f = fixture(t, {ids: [OLD, OTHER]});
  await f.answer(0, status('creating'));
  await f.answer(f.poll(), status('sent'));
  assert.deepEqual(f.opened, [], 'status can arrive before catalog propagation');
  f.list.set(catalog(OLD));
  assert.deepEqual(f.opened, [NEW]);
  f.list.set(catalog(NEW));
  f.selection.set({sessionId: NEW});
  f.panel.set({activePanelId: null});
  assert.deepEqual(f.opened, [NEW]);
});

for (const interruption of ['another session', 'active panel']) {
  test(`catalog-lag navigation is cancelled when the user opens ${interruption}`, async t => {
    const f = fixture(t, {ids: [OLD, OTHER]});
    await f.answer(0, status('waiting'));
    await f.answer(f.poll(), status('sent'));
    if (interruption === 'another session') f.select(OTHER);
    else f.panel.set({activePanelId: 'settings'});
    f.list.set(catalog(interruption === 'another session' ? OTHER : OLD));
    f.panel.set({activePanelId: null});
    f.select(OLD);
    await f.answer(f.poll(), status('sent'));
    assert.deepEqual(f.opened, [], 'a queued automatic jump cannot outlive user navigation');
  });
}

test('initial sent history is manual only and observed transitions survive a client reload', async t => {
  const storage = new Map();
  const first = fixture(t, {storage});
  await first.answer(0, status('sent'));
  assert.deepEqual(first.opened, []);
  await first.answer(first.poll(), status('sent'));
  assert.deepEqual(first.opened, []);
  assert.ok(JSON.parse(storage.get(OBSERVED_KEY)).length > 0);
  button(first.footer(), '打开接力会话').props.onClick();
  assert.deepEqual(first.opened, [NEW]);
  first.dispose();
  const reloaded = fixture(t, {storage});
  await reloaded.answer(0, status('waiting'));
  await reloaded.answer(reloaded.poll(), status('sent'));
  assert.deepEqual(reloaded.opened, [], 'observed successor must not jump again after reload');
});

test('disabled relay status keeps a new sent record manual only', async t => {
  const f = fixture(t);
  await f.answer(0, status('waiting'));
  await f.answer(f.poll(), status('sent', {enabled: false}));
  assert.deepEqual(f.opened, []);
  await f.answer(f.poll(), status('sent', {enabled: true}));
  assert.deepEqual(f.opened, [], 'reenabling must not replay an already observed handoff');
  assert.match(text(f.footer()), /打开接力会话/);
});

test('retry and enable/disable controls send exact RPC arguments, fence duplicate clicks, and render returned state', async t => {
  const f = fixture(t);
  await f.answer(0, status('error', {records: [record('error', {error: 'Migration failed'})]}));
  button(f.footer(), '重试接力').props.onClick();
  assert.equal(f.calls[1].url, 'sessionRelayRemote/control');
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[1].payload)), {args: {command: {action: 'retry', sessionId: OLD}}});
  assert.equal(button(f.footer(), '重试接力').props.disabled, true);
  f.toggle().props.onClick();
  assert.equal(f.calls.length, 2, 'busy controller must reject a duplicate control');
  await f.answer(1, status('waiting'));
  button(f.footer(), '暂停自动接力').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[2].payload.args.command)), {action: 'disable'});
  await f.answer(2, status('waiting', {enabled: false}));
  assert.equal(f.toggle().props['aria-pressed'], false);
  f.toggle().props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[3].payload.args.command)), {action: 'enable'});
  await f.answer(3, status('waiting'));
  assert.equal(f.toggle().props['aria-pressed'], true);
});

test('a stale in-flight status poll cannot overwrite a successful control response', async t => {
  const f = fixture(t);
  await f.answer(0, status('watching'));
  const stale = f.poll();
  button(f.footer(), '暂停自动接力').props.onClick();
  await f.answer(2, status('watching', {enabled: false}));
  assert.equal(f.toggle().props['aria-pressed'], false);
  await f.answer(stale, status('sent'));
  assert.equal(f.toggle().props['aria-pressed'], false);
  assert.deepEqual(f.opened, [], 'discarded stale poll must not cause navigation');
});

test('control failure renders an actionable error and releases the busy state', async t => {
  const f = fixture(t);
  await f.answer(0, status('error'));
  button(f.footer(), '重试接力').props.onClick();
  await f.answer(1, null, {ok: false, error: {code: 'gateway/unavailable', message: 'Host unavailable'}});
  assert.match(text(f.footer()), /接力操作未完成：Host unavailable/);
  assert.equal(button(f.footer(), '重试接力').props.disabled, false);
  assert.equal(f.footer().props['data-error'], true);
});

test('disposing aborts in-flight fetches, unsubscribes stores, removes styles and cancels every timer', async t => {
  const f = fixture(t);
  await f.answer(0, status('waiting'));
  f.footer();
  const pending = f.poll();
  assert.equal(f.list.size, 1);
  assert.equal(f.selection.size, 1);
  assert.equal(f.panel.size, 1);
  assert.equal(f.calls[pending].init.signal.aborted, false);
  f.dispose();
  await nextTurn();
  assert.equal(f.calls[pending].init.signal.aborted, true);
  assert.equal(f.list.size + f.selection.size + f.panel.size, 0);
  assert.equal(f.timers.size, 0, 'abort cleanup must clear request timeout and not restart polling');
  assert.equal(f.styles.length, 0);
  f.list.set(catalog(OLD));
  f.select(OLD);
  f.panel.set({activePanelId: null});
  assert.deepEqual(f.opened, []);
  assert.equal(f.calls.length, 2);
});

test('RPC status failures keep enable disabled and recover on the next successful poll', async t => {
  const f = fixture(t);
  await f.answer(0, null, {ok: false, error: {message: 'RPC offline'}});
  assert.match(text(f.footer()), /RPC offline/);
  assert.equal(button(f.footer(), '启用自动接力').props.disabled, true);
  await f.answer(f.poll(), status('watching', {enabled: false}));
  assert.equal(button(f.footer(), '启用自动接力').props.disabled, false);
  button(f.footer(), '启用自动接力').props.onClick();
  await f.answer(2, status());
  assert.equal(button(f.footer(), '暂停自动接力').props.disabled, false);
  f.dispose();
  assert.equal(f.timers.size, 0);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

test('missing successor triggers the public catalog refresh and then automatic navigation', async t => {
  const f = fixture(t, {ids: [OLD, OTHER], refresh({list}) { list.set(catalog(OLD)); }});
  await f.answer(0, status('waiting'));
  await f.answer(f.poll(), status('sent'));
  assert.equal(f.refreshes.length, 1);
  assert.deepEqual(f.opened, [NEW]);
});

test('an old in-flight catalog snapshot is retried on status polling, with a three-pull limit', async t => {
  const f = fixture(t, {ids: [OLD, OTHER]});
  await f.answer(0, status('waiting'));
  for (let i = 0; i < 5; i++) await f.answer(f.poll(), status('sent'));
  assert.equal(f.refreshes.length, 3, 'do not pull the whole catalog forever');
  assert.deepEqual(f.opened, []);
  button(f.footer(), '打开接力会话').props.onClick();
  await nextTurn();
  assert.equal(f.refreshes.length, 4, 'explicit open may retry after automatic budget');
  assert.match(text(f.footer()), /会话列表尚未包含目标/);
});

test('a stale first catalog pull can recover on the next poll', async t => {
  let count = 0;
  const f = fixture(t, {ids: [OLD, OTHER], refresh({list}) {
    if (++count === 2) list.set(catalog(OLD));
  }});
  await f.answer(0, status('waiting'));
  await f.answer(f.poll(), status('sent'));
  assert.deepEqual(f.opened, []);
  await f.answer(f.poll(), status('sent'));
  assert.deepEqual(f.opened, [NEW]);
  assert.equal(f.refreshes.length, 2);
});

for (const interruption of ['another session', 'active panel', 'dispose', 'disable']) {
  test(`an asynchronous catalog refresh cannot jump after ${interruption}`, async t => {
    const pull = deferred();
    const f = fixture(t, {ids: [OLD, OTHER], refresh: () => pull.promise});
    await f.answer(0, status('waiting'));
    await f.answer(f.poll(), status('sent'));
    assert.equal(f.refreshes.length, 1);
    if (interruption === 'another session') f.select(OTHER);
    if (interruption === 'active panel') f.panel.set({activePanelId: 'settings'});
    if (interruption === 'dispose') f.dispose();
    if (interruption === 'disable') await f.answer(f.poll(), status('sent', {enabled: false}));
    pull.resolve();
    await nextTurn();
    f.list.set(catalog(interruption === 'another session' ? OTHER : OLD));
    assert.deepEqual(f.opened, []);
  });
}

test('manual open and automatic navigation share a single catalog pull', async t => {
  const pull = deferred();
  const f = fixture(t, {ids: [OLD, OTHER], refresh: () => pull.promise});
  await f.answer(0, status('waiting'));
  await f.answer(f.poll(), status('sent'));
  button(f.footer(), '打开接力会话').props.onClick();
  button(f.footer(), '打开接力会话').props.onClick();
  await nextTurn();
  assert.equal(f.refreshes.length, 1);
  f.list.set(catalog(OLD));
  pull.resolve();
  await nextTurn();
  assert.deepEqual(f.opened, [NEW]);
});

test('manual open refreshes an unlisted historical successor and respects intervening navigation', async t => {
  const pull = deferred();
  const f = fixture(t, {ids: [OLD, OTHER], refresh: () => pull.promise});
  await f.answer(0, status('sent'));
  button(f.footer(), '打开接力会话').props.onClick();
  await nextTurn();
  f.select(OTHER);
  f.list.set(catalog(OTHER));
  pull.resolve();
  await nextTurn();
  assert.deepEqual(f.opened, []);
  button(f.footer(), '打开接力会话').props.onClick();
  assert.deepEqual(f.opened, [NEW]);
});

test('refresh failure is visible and can recover without another relay being created', async t => {
  let fail = true;
  const f = fixture(t, {ids: [OLD, OTHER], refresh({list}) {
    if (fail) throw new Error('catalog disconnected');
    list.set(catalog(OLD));
  }});
  await f.answer(0, status('waiting'));
  await f.answer(f.poll(), status('sent'));
  assert.match(text(f.footer()), /刷新接力会话列表失败：catalog disconnected/);
  fail = false;
  await f.answer(f.poll(), status('sent'));
  assert.deepEqual(f.opened, [NEW]);
});

test('composer footer discovers the newest terminal successor without the source being selected', async t => {
  const f = fixture(t, {selected: OTHER, ids: [OLD, OTHER], refresh({list}) { list.set(catalog(OTHER)); }});
  await f.answer(0, status('sent', {records: [
    record('sent', {successorId: 'intermediate', updatedAt: '2026-11-25T10:00:00Z'}),
    {sessionId: 'intermediate', successorId: NEW, phase: 'sent', updatedAt: '2026-11-25T11:00:00Z'},
    {sessionId: 'older-source', successorId: 'older-target', phase: 'sent', updatedAt: '2026-11-25T09:00:00Z'},
  ]}));
  assert.deepEqual(f.opened, [], 'initial persisted history remains manual');
  const recent = button(f.footer(OTHER), '打开最近接力');
  assert.match(recent.props.title, new RegExp(NEW));
  recent.props.onClick();
  await nextTurn();
  assert.equal(f.refreshes.length, 1);
  assert.deepEqual(f.opened, [NEW]);
});
