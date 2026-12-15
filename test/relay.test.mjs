import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {SessionRelay, DEFAULTS, foldAttempts, relayOptions} from '../lib/relay.js';
import {handleRequestError, isSessionTurnLimitFailure} from '../lib/index.js';

const providerTurnLimit = Object.freeze({code: 'INVALID_REQUEST', status: 400,
  message: 'magpie-responses API error (400): {"code":"session_turn_limit_exceeded","message":"This conversation has reached 100 model turns.","type":"invalid_request_error"}'});

const message = input => Object.freeze({id: randomUUID(), role: 'user', ...input});
const input = text => message({source: {kind: 'user'}, content: [{type: 'text', text}]});
const rejectNext = async () => {throw Error('source must remain fenced');};
const kickoff = agent => [...agent.session.deriveMessages(), ...agent.inbox.nextStep, ...agent.inbox.nextTurn]
  .filter(item => item.source?.kind === 'session-relay' && item.source.part === 'kickoff');
const fence = (f, messages = []) => f.relay.preStep({agent: f.source, messages}, rejectNext);

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-relay-test-'));
  const agents = new Map(), goals = new Map(), workspaces = new Map(), attachments = [], flushes = [], created = [], jobData = [], jobReads = [], jobResults = new Map(), warnings = [], relays = [];
  let activities = [];
  const makeAgent = (id, attempts = 0, cwd = 'C:/project') => {
    const history = [];
    const inbox = {
      nextStep: [], nextTurn: [],
      append(target, item) {this[target === 'next-step' ? 'nextStep' : 'nextTurn'].push(item);},
      prepend(target, item) {this[target === 'next-step' ? 'nextStep' : 'nextTurn'].unshift(item);},
      remove(id) {for (const key of ['nextStep', 'nextTurn']) this[key] = this[key].filter(item => item.id !== id);},
    };
    const agent = {id, status: 'idle', options: {maxTokens: 4096}, inbox, wakeups: 0, history,
      session: {id, header: {cwd, agentPreset: 'coding'}, attempts, deriveMessages: () => history},
      model: {current: () => ({provider: 'magpie-responses', model: 'xingchi/gpt-6.1-sol', reasoningEffort: 'max'}), select: async selection => {agent.selection = selection;}},
      inject(item) {assert.ok(item.id && item.role); inbox.append('next-step', item);},
      followup(item) {assert.ok(item.id && item.role); inbox.append('next-turn', item); agent.wakeups++;},
    };
    agents.set(id, agent);
    return agent;
  };
  const source = makeAgent('session-source', options.attempts ?? 90);
  source.session.effectiveCwd = 'C:/effective-project';
  const makeWorkspace = (id, path = 'C:/project', sessionIds = []) => {
    const workspace = {id, path, sessionIds: [...sessionIds], async attachSession(sessionId) {
      const agent = agents.get(sessionId);
      if (!agent) throw Error('session header missing');
      if (agent.session.header.cwd !== workspace.path) throw Error('session cwd differs from workspace path');
      attachments.push({workspaceId: id, sessionId});
      if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId);
    }};
    workspaces.set(id, workspace);
    return workspace;
  };
  if (options.grouped) makeWorkspace('workspace-source', 'C:/project', [source.id]);
  source.history.push(input('Implement the requested feature and verify it. Do not install dependencies or publish.'));
  goals.set(source.id, {id: 'goal-source', revision: 1, phase: 'active', activation: 'armed', objective: 'Finish the feature', maxGoalRounds: 20, roundsStarted: 3});
  const services = {
    goals: {
      get: agent => goals.get(agent.id),
      disarm: agent => {goals.set(agent.id, {...goals.get(agent.id), activation: 'disarmed'});},
      create: (agent, goal) => {
        assert.ok(agent.inbox.nextStep.length > 0, 'handoff is queued before arming');
        goals.set(agent.id, {...goal, id: `goal-${agent.id}`, revision: 1, phase: 'active', activation: 'armed', roundsStarted: 0});
      },
    },
    permissionPresets: {
      current: () => options.custom ? 'custom' : 'danger-full-access',
      permissionState: () => ({sandbox: 'danger-full-access', approval: 'never'}),
      set: (session, preset) => {session.permission = preset;},
    },
    jobs: {
      list: () => jobData,
      get: (id, caller) => {const job = jobData.find(item => item.id === id); assert.equal(job.owner, caller); return job;},
      read: (id, caller) => {
        const job = jobData.find(item => item.id === id);
        assert.ok(job); assert.equal(job.owner, caller, 'completed results must be collected under the source owner');
        const consumed = jobReads.some(read => read.id === id);
        jobReads.push({id, caller});
        if (consumed) return {chunks: [], job};
        return jobResults.get(id) ?? {chunks: [{text: `result of ${id}`}], result: {exitCode: 0}, job};
      },
    },
    llm: {
      listProviders: () => options.providers ?? [{id: 'magpie-responses', name: 'Magpie'}, {id: 'other', name: 'Other'}],
      listModels: async provider => provider === 'magpie-responses'
        ? [{id: 'xingchi/gpt-6.1-sol', name: 'GPT-6.1 Sol'}, {id: 'xingchi/gpt-6.3-astra', name: 'GPT-6.3 Astra'}]
        : [{id: 'local/A', name: 'Local A'}, {id: 'local/B', name: 'Local B'}],
    },
  };
  const ctx = {get: key => services[key], logger: {warn: text => warnings.push(text)},
    agents: {list: () => [...agents.values()], get: id => agents.get(id), withoutInitiator: fn => fn()},
    sessions: {flush: async session => {flushes.push(session.id);}},
    workspaceRegistry: {list: () => [...workspaces.values()], get: id => workspaces.get(id), archivedSessionIds: []},
    workingDirectory: {
      get: session => session.effectiveCwd ?? session.header.cwd,
      set: async (agent, cwd) => {agent.session.effectiveCwd = cwd;},
    },
    waterfall: async () => activities,
    sessionController: {
      resolveAgent: async id => agents.has(id) ? {agent: agents.get(id)} : {error: {code: 'session/not-found'}},
      create: async request => {
        assert.ok(!(request.workspaceId !== undefined && request.cwd !== undefined), 'Controller forbids workspaceId together with cwd');
        const workspace = request.workspaceId === undefined ? undefined : workspaces.get(request.workspaceId);
        if (request.workspaceId !== undefined && !workspace) throw Error('workspace not found');
        created.push(request);
        makeAgent(request.sessionId, 0, workspace?.path ?? request.cwd);
        if (workspace) await workspace.attachSession(request.sessionId);
        return {sessionId: request.sessionId};
      },
    },
  };
  const projection = {stateOf: session => ({attempts: session.attempts})};
  async function load() {
    const instance = new SessionRelay(ctx, {directory, projection, createMessage: message,
      config: options.config ?? {models: ['xingchi/gpt-6.1-sol', 'xingchi/gpt-6.3-astra']}});
    relays.push(instance); await instance.init(); return instance;
  }
  t.after(async () => {for (const instance of relays) await instance.dispose(); await rm(directory, {recursive: true, force: true});});
  const relay = await load();
  return {relay, source, agents, goals, ctx, services, created, flushes, directory, jobData, jobReads, jobResults, warnings, makeAgent, makeWorkspace, workspaces, attachments, load,
    activity: value => {activities = value;},
    successor: () => agents.get(relay.records.get(source.id)?.successorId),
  };
}

test('删除最后一个模型停止接力，开关和名单分别持久化，重新添加后恢复', async t => {
  const id = 'xingchi/gpt-6.1-sol';
  const f = await fixture(t, {config: {models: [id]}});
  await fence(f);
  await f.relay.updateSettings('removeModel', id);
  assert.deepEqual(f.relay.status().records, []);
  assert.deepEqual(f.relay.status().availableModels, [id]);
  await f.relay.control('disable');
  const relay = await f.load();
  assert.equal(relay.enabled, false);
  await relay.control('enable');
  assert.equal(relay.eligible(f.source), false);
  assert.equal(relay.matches({provider: 'magpie-responses', model: 'random'}), false);
  await Promise.all([...relay.operations]);
  assert.equal(f.created.length, 0);
  await relay.updateSettings('addModel', ` ${id} `);
  assert.equal(relay.eligible(f.source), true);
  assert.equal((await f.load()).eligible(f.source), true);
});

test('状态暴露宿主全部模型目录，供勾选界面按提供方分组展示', async t => {
  const f = await fixture(t);
  const catalog = await f.relay.refreshCatalog();
  assert.deepEqual(catalog.providers, [{id: 'magpie-responses', name: 'Magpie'}, {id: 'other', name: 'Other'}]);
  assert.deepEqual(catalog.models.map(item => [item.provider, item.model, item.name]), [
    ['magpie-responses', 'xingchi/gpt-6.1-sol', 'GPT-6.1 Sol'],
    ['magpie-responses', 'xingchi/gpt-6.3-astra', 'GPT-6.3 Astra'],
    ['other', 'local/A', 'Local A'],
    ['other', 'local/B', 'Local B'],
  ]);
  const status = f.relay.status();
  assert.equal(status.catalogReady, true);
  assert.deepEqual(status.catalog, catalog.models);
  assert.deepEqual(status.catalogProviders, catalog.providers);
});

test('默认不打包任何模型，避免出现列表外的幽灵默认项', async t => {
  assert.deepEqual(DEFAULTS.models, []);
  assert.deepEqual(DEFAULTS.providers, []);
  const f = await fixture(t, {config: {}});
  const status = f.relay.status();
  assert.deepEqual(status.models, []);
  assert.deepEqual(status.catalog, []);
  assert.equal(f.relay.eligible(f.source), false, '未勾选时不会自动接力');
});

test('Cordis 未注入 llm 时目录读取降级为已就绪的错误状态，而不是一直加载', async t => {
  const f = await fixture(t);
  const get = f.ctx.get;
  f.ctx.get = key => key === 'llm' ? undefined : get(key);
  Object.defineProperty(f.ctx, 'llm', {get() {throw new Error('cannot get property "llm" without inject');}});
  const catalog = await f.relay.refreshCatalog();
  assert.deepEqual(catalog.models, []);
  const status = f.relay.status();
  assert.equal(status.catalogReady, true);
  assert.match(status.catalogError, /尚未就绪/);
});

test('目录全部读取失败也会退出加载态并可重试', async t => {
  const f = await fixture(t);
  f.services.llm = {listProviders: () => [{id: 'magpie-responses', name: 'Magpie'}],
    listModels: async () => {throw Error('catalog offline');}};
  const catalog = await f.relay.refreshCatalog();
  assert.deepEqual(catalog.models, []);
  assert.match(catalog.error, /catalog offline/);
  assert.equal(f.relay.status().catalogReady, true);
});

test('勾选名单整体保存：跨提供方生效、清空即停止并持久化', async t => {
  const f = await fixture(t, {config: {models: ['xingchi/gpt-6.1-sol']}});
  await f.relay.updateSettings('setModels', [' local/A ', 'xingchi/gpt-6.1-sol', 'local/A']);
  assert.deepEqual(f.relay.modelList().models, ['local/A', 'xingchi/gpt-6.1-sol']);
  assert.equal(f.relay.matches({provider: 'other', model: 'local/A'}), true);
  assert.equal(f.relay.matches({provider: 'other', model: 'xingchi/gpt-6.1-sol'}), true);
  assert.equal(f.relay.matches({provider: 'magpie-responses', model: 'xingchi/gpt-6.3-astra'}), false);
  assert.equal(f.relay.matches({provider: 'xingchi', model: 'xingchi/gpt-6.3-astra'}), false, 'Astra 仍限 magpie-responses');
  for (const invalid of [undefined, 'local/A', [42], ['a b'], Array.from({length: 501}, (_, index) => `m/${index}`)]) {
    await assert.rejects(f.relay.updateSettings('setModels', invalid));
  }
  await f.relay.updateSettings('setModels', []);
  assert.deepEqual(f.relay.modelList().models, []);
  assert.equal(f.relay.eligible(f.source), false);
  assert.deepEqual(f.relay.status().records, []);
  const reloaded = await f.load();
  assert.deepEqual(reloaded.modelList().models, []);
  assert.equal(reloaded.eligible(f.source), false);
  const settings = JSON.parse(await readFile(join(f.directory, 'settings.json'), 'utf8'));
  assert.deepEqual(settings.models, []);
});

test('模型目录读取失败不影响接力状态，下次仍可重试', async t => {
  const f = await fixture(t);
  f.services.llm = {
    listProviders: () => [{id: 'broken', name: 'Broken'}, {id: 'other', name: 'Other'}],
    listModels: async provider => {
      if (provider === 'broken') throw Error('provider offline');
      return [{id: 'local/A', name: 'Local A'}];
    },
  };
  const catalog = await f.relay.refreshCatalog();
  assert.deepEqual(catalog.models.map(item => item.model), ['local/A']);
  assert.ok(f.warnings.some(text => text.includes('provider offline')));
  assert.equal(f.relay.status().catalogReady, true);
});

test('模型修改校验、并发保存和写入失败回滚', async t => {
  const {relay, load} = await fixture(t);
  await Promise.all([relay.updateSettings('addModel', 'local/A'), relay.control('disable'), relay.updateSettings('addModel', 'local/B')]);
  const loaded = await load();
  assert.deepEqual(loaded.modelList().models.slice(-2), ['local/A', 'local/B']);
  assert.equal(loaded.enabled, false);
  // A saved selection is the whole intent, so it is no longer narrowed by the packaged provider scope.
  assert.equal(loaded.matches({provider: 'other', model: 'local/A'}), true);
  for (const id of ['', null, 'a b', 'a\nb', 'z'.repeat(257), 'local/A']) await assert.rejects(relay.updateSettings('addModel', id));
  await assert.rejects(relay.updateSettings('removeModel', 'no-such-model'));
  relay.atomic = async () => {throw Error('write failed');};
  await assert.rejects(relay.updateSettings('removeModel', 'local/A'), /write failed/);
  assert.deepEqual(relay.modelList(), loaded.modelList());
});

test('counter includes successes and failed attempts without counting tools or human turns', () => {
  let state = {attempts: 0};
  assert.equal(foldAttempts(state, {type: 'turn/start'}), state);
  for (const type of ['assistant/message', 'tool/result', 'assistant/attempt', 'user/message']) state = foldAttempts(state, {type});
  assert.equal(state.attempts, 2);
  assert.throws(() => relayOptions({prepareAt: 90, rolloverAt: 90}));
  assert.throws(() => relayOptions({rolloverAt: 100}));
});

const astra = Object.freeze({provider: 'magpie-responses', model: 'xingchi/gpt-6.3-astra', reasoningEffort: 'high'});

test('默认配置识别 6.3 和 6.1，排除子代理、其他供应商及近似名称', async t => {
  const {relay, source} = await fixture(t);
  assert.equal(relay.eligible(source), true);
  source.model.current = () => astra;
  assert.equal(relay.eligible(source), true);
  source.session.header.origin = 'subagent';
  assert.equal(relay.eligible(source), false);
  delete source.session.header.origin;
  source.model.current = () => ({...astra, provider: 'other'});
  assert.equal(relay.eligible(source), false);
  source.model.current = () => ({...astra, model: astra.model + '-preview'});
  assert.equal(relay.eligible(source), false);
});

test('6.3 主会话从监测到准备再到交接，后继保留选定模型、推理强度和消息', async t => {
  const f = await fixture(t, {attempts: 84, grouped: true});
  f.source.model.current = () => astra;
  const status = () => f.relay.status().records.find(item => item.sessionId === f.source.id);
  assert.equal(status()?.phase, 'watching');
  assert.equal(status().attempts, 84);
  f.relay.observe(f.source);
  assert.equal(f.relay.records.size, 0);
  f.source.session.attempts = 85;
  f.relay.observe(f.source);
  await Promise.all([...f.relay.operations]);
  assert.equal(status().phase, 'prepared');
  assert.deepEqual(JSON.parse(await readFile(f.relay.path(f.source.id), 'utf8')).model, astra);
  f.source.session.attempts = 89;
  assert.equal((await f.relay.preStep({agent: f.source}, async () => ({kind: 'enter'}))).kind, 'enter');
  f.source.session.attempts = 90;
  const pending = input('保持现有目录');
  assert.equal((await fence(f, [pending])).kind, 'reject');
  assert.equal(status().phase, 'waiting');
  await f.relay.migrate(f.source);
  await f.relay.migrate(f.source);
  assert.equal(status().phase, 'sent');
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].workspaceId, 'workspace-source');
  assert.deepEqual(f.successor().selection, astra);
  assert.equal(f.successor().wakeups, 1);
  assert.equal(f.successor().inbox.nextStep.filter(item => item.id === pending.id).length, 1);
});

test('明确限定为旧模型时不擅自接入 6.3', async t => {
  const f = await fixture(t, {config: {models: ['xingchi/gpt-6.1-sol']}});
  f.source.model.current = () => astra;
  assert.equal(f.relay.eligible(f.source), false);
  assert.equal(f.relay.status().records.length, 0);
});

test('provider turn limit recognition accepts the exact machine code and wrapped normalized message only', () => {
  for (const failure of [{code: 'session_turn_limit_exceeded'}, providerTurnLimit,
    {code: 'INVALID_REQUEST', message: 'session_turn_limit_exceeded'},
    {message: 'Upstream: session_turn_limit_exceeded (100 turns)'}]) {
    assert.equal(isSessionTurnLimitFailure(failure), true);
  }
  for (const failure of [undefined, null, {}, {message: 100},
    {code: 'RATE_LIMIT', message: '100 requests per minute'},
    {code: 'INVALID_REQUEST', status: 400, message: 'This conversation has reached 100 model turns.'},
    {code: 'context_length_exceeded'}, {message: 'not_session_turn_limit_exceeded'},
    {message: 'session_turn_limit_exceeded_extra'}, {message: 'session_turn_limit_exceeded2'}]) {
    assert.equal(isSessionTurnLimitFailure(failure), false);
  }
});

test('an upstream limit at local attempt 80 stops retries and relays only after idle, jobs and subagents settle', async t => {
  const f = await fixture(t, {attempts: 80});
  f.source.status = 'running';
  const queued = message({source: {kind: 'user'}, content: [{type: 'text', text: 'Keep this pending constraint'},
    {type: 'image', data: 'pending-image', mimeType: 'image/png'}]});
  f.source.inbox.append('next-turn', queued);
  f.jobData.push({id: 'limit-job', owner: f.source.id, status: 'running'});
  const result = await handleRequestError(f.relay, {agent: f.source, failure: providerTurnLimit,
    signal: new AbortController().signal}, rejectNext);
  assert.equal(result, undefined, 'the capped request series must not retry');
  const saved = JSON.parse(await readFile(f.relay.path(f.source.id), 'utf8'));
  assert.equal(saved.attempts, 80);
  assert.equal(saved.phase, 'waiting');
  assert.equal(f.relay.config.prepareAt, 85);
  assert.equal(f.relay.config.rolloverAt, 90);
  assert.equal(f.goals.get(f.source.id).activation, 'disarmed');
  assert.ok(f.flushes.includes(f.source.id));
  f.relay.tick(); await Promise.all([...f.relay.operations]);
  assert.equal(f.created.length, 0, 'the request-error hook cannot migrate a running source');
  f.source.status = 'idle';
  f.relay.tick(); await Promise.all([...f.relay.operations]);
  assert.equal(f.created.length, 0, 'owned running jobs still block an early rollover');
  f.jobData[0].status = 'completed'; f.activity([{kind: 'subagent'}]);
  f.relay.tick(); await Promise.all([...f.relay.operations]);
  assert.equal(f.created.length, 0);
  assert.equal(f.jobReads.length, 0, 'do not consume completed job output before all activities settle');
  f.activity([]);
  f.relay.tick(); await Promise.all([...f.relay.operations]);
  const successor = f.successor();
  assert.equal(f.relay.records.get(f.source.id).phase, 'sent');
  assert.equal(f.created.length, 1);
  assert.equal(successor.wakeups, 1);
  assert.equal(f.goals.get(successor.id).maxGoalRounds, 17);
  assert.equal(successor.session.permission, 'danger-full-access');
  assert.deepEqual(successor.selection, f.source.model.current());
  assert.deepEqual(successor.inbox.nextStep.find(item => item.id === queued.id), queued);
  assert.equal(f.source.inbox.nextTurn.length, 0);
  assert.deepEqual(f.jobReads, [{id: 'limit-job', caller: f.source.id}]);
  f.relay.tick(); await Promise.all([...f.relay.operations]);
  assert.equal(f.created.length, 1);
  assert.equal(successor.wakeups, 1);
});

for (const phase of ['waiting', 'creating', 'error']) {
  test(`an early ${phase} rollover stays fenced below 90 after a service reload`, async t => {
    const f = await fixture(t, {attempts: 80});
    await handleRequestError(f.relay, {agent: f.source, failure: providerTurnLimit}, rejectNext);
    const record = f.relay.records.get(f.source.id);
    record.phase = phase;
    await f.relay.save(record);
    await f.relay.dispose();
    const reloaded = await f.load();
    const latest = input('Latest input while the source waits for early rollover');
    assert.equal((await reloaded.preStep({agent: f.source, messages: [latest]}, rejectNext)).kind, 'reject');
    assert.equal(reloaded.records.get(f.source.id).successorId, record.successorId);
    assert.equal(f.source.inbox.nextTurn[0].id, latest.id);
    assert.equal(f.created.length, 0);
    await reloaded.migrate(f.source);
    const successor = f.agents.get(record.successorId);
    assert.equal(f.created.length, 1);
    assert.equal(successor.inbox.nextStep.filter(item => item.id === latest.id).length, 1);
    assert.equal(successor.wakeups, 1);
  });
}

test('an early limit remains fenced after its first checkpoint write fails', async t => {
  const f = await fixture(t, {attempts: 80});
  const atomic = f.relay.atomic.bind(f.relay);
  f.relay.atomic = async () => {throw Error('temporary checkpoint write failure');};
  await handleRequestError(f.relay, {agent: f.source, failure: providerTurnLimit}, rejectNext);
  assert.equal(f.relay.records.size, 0);
  const latest = input('Recover this input after storage is writable again');
  assert.equal((await fence(f, [latest])).kind, 'reject');
  assert.equal(f.source.inbox.nextTurn[0].id, latest.id);
  f.relay.atomic = atomic;
  assert.equal((await fence(f, [latest])).kind, 'reject');
  const saved = JSON.parse(await readFile(f.relay.path(f.source.id), 'utf8'));
  assert.equal(saved.phase, 'waiting');
  assert.equal(saved.rolloverRequested, true);
  await f.relay.dispose();
  const reloaded = await f.load();
  assert.equal((await reloaded.preStep({agent: f.source, messages: []}, rejectNext)).kind, 'reject');
});

test('a delayed preparation error cannot overwrite a newer early-rollover checkpoint', async t => {
  const f = await fixture(t, {attempts: 85});
  await f.relay.checkpoint(f.source);
  const blocker = Promise.withResolvers();
  const blocked = f.relay.lock(f.source.id, () => blocker.promise);
  const capped = handleRequestError(f.relay, {agent: f.source, failure: providerTurnLimit}, rejectNext);
  const reported = f.relay.report(f.source.id, new Error('old preparation failure'));
  let phaseWhileLocked;
  try {
    await Promise.resolve();
    phaseWhileLocked = f.relay.records.get(f.source.id).phase;
  } finally {
    blocker.resolve();
    await Promise.all([blocked, capped, reported]);
  }
  assert.equal(phaseWhileLocked, 'prepared', 'error reporting must wait on the session lock');
  const saved = JSON.parse(await readFile(f.relay.path(f.source.id), 'utf8'));
  assert.equal(saved.phase, 'waiting');
  assert.equal(saved.rolloverRequested, true);
  assert.equal(saved.error, undefined, 'the newer successful checkpoint supersedes the old failure');
  assert.equal((await fence(f)).kind, 'reject');
});

test('a preparation error before 90 does not fence an otherwise admissible request', async t => {
  const f = await fixture(t, {attempts: 85});
  await f.relay.checkpoint(f.source);
  await f.relay.report(f.source.id, new Error('preparation checkpoint failed'));
  assert.equal(f.relay.records.get(f.source.id).phase, 'error');
  let entered = 0;
  assert.deepEqual(await f.relay.preStep({agent: f.source, messages: []}, async () => {
    entered++; return {kind: 'enter', messages: []};
  }), {kind: 'enter', messages: []});
  assert.equal(entered, 1);
  assert.equal(f.goals.get(f.source.id).activation, 'armed');
  f.source.session.attempts = 90;
  assert.equal((await fence(f)).kind, 'reject');
});

test('ordinary errors below 90 keep delegating to the existing request-error waterfall', async t => {
  const f = await fixture(t, {attempts: 80});
  let delegated = 0;
  const next = async () => {delegated++; return {kind: 'retry'};};
  const failures = [
    {code: 'RATE_LIMIT', message: 'Too many requests', status: 429},
    {code: 'TRANSPORT', message: 'connection lost mid-reply (unexpected EOF)'},
    {code: 'INVALID_REQUEST', message: 'context_length_exceeded', status: 400},
    {code: 'INVALID_REQUEST', message: 'insufficient_quota', status: 400},
    {code: 'INVALID_REQUEST', message: 'session_turn_limit_exceeded_extra', status: 400},
    {code: 'INVALID_REQUEST', message: 'This conversation has reached 100 model turns.', status: 400},
  ];
  for (const failure of failures) {
    assert.deepEqual(await handleRequestError(f.relay, {agent: f.source, failure}, next), {kind: 'retry'});
  }
  assert.equal(delegated, failures.length);
  assert.equal(f.relay.records.size, 0);
  assert.equal(f.goals.get(f.source.id).activation, 'armed');
});

test('provider limits respect disabled mode, root model eligibility and aborted requests', async t => {
  const f = await fixture(t, {attempts: 80});
  let delegated = 0;
  const next = async () => {delegated++; return {kind: 'retry'};};
  const payload = {agent: f.source, failure: providerTurnLimit};
  f.relay.enabled = false;
  await handleRequestError(f.relay, payload, next);
  f.relay.enabled = true;
  f.source.session.header.origin = 'subagent';
  await handleRequestError(f.relay, payload, next);
  delete f.source.session.header.origin;
  const current = f.source.model.current;
  f.source.model.current = () => ({provider: 'other-provider', model: 'xingchi/unlisted-model'});
  await handleRequestError(f.relay, payload, next);
  f.source.model.current = () => ({provider: 'magpie-responses', model: 'other-model'});
  await handleRequestError(f.relay, payload, next);
  f.source.model.current = current;
  await handleRequestError(f.relay, {...payload, signal: AbortSignal.abort()}, next);
  assert.equal(delegated, 5);
  assert.equal(f.relay.records.size, 0);
  assert.equal(f.goals.get(f.source.id).activation, 'armed');
});

test('ordinary request errors at 90 still use the existing rollover fence', async t => {
  const f = await fixture(t);
  assert.equal(await handleRequestError(f.relay, {agent: f.source,
    failure: {code: 'TRANSPORT', message: 'temporary disconnect'}}, rejectNext), undefined);
  assert.equal(f.relay.records.get(f.source.id).phase, 'waiting');
  assert.equal(f.created.length, 0);
});

test('the 89th completed attempt admits the next request and the 90th durably fences it', async t => {
  const f = await fixture(t, {attempts: 89});
  let entered = 0;
  const request = input('Also preserve existing settings.');
  const next = async () => {entered++; return {kind: 'enter'};};
  assert.equal((await f.relay.preStep({agent: f.source, messages: [request]}, next)).kind, 'enter');
  f.source.session.attempts = 90;
  assert.equal((await f.relay.preStep({agent: f.source, messages: [request]}, next)).kind, 'reject');
  assert.equal(entered, 1);
  assert.equal(f.created.length, 0, 'creation waits until the source is idle');
  const saved = JSON.parse(await readFile(f.relay.path(f.source.id), 'utf8'));
  assert.equal(saved.pending[0].id, request.id);
  assert.equal(f.source.inbox.nextTurn[0].id, request.id, 'claimed input remains recoverable on the source');
  assert.equal(f.goals.get(f.source.id).activation, 'disarmed');
});

test('successful fencing restores portable claims in arrival order ahead of newer queued input', async t => {
  const f = await fixture(t);
  const first = input('First claimed constraint'), second = input('Second claimed constraint'), newer = input('Newer queued input');
  const goalNudge = message({source: {kind: 'goal'}, content: [{type: 'text', text: 'Synthetic continuation'}]});
  f.source.inbox.append('next-turn', newer);
  await fence(f, [first, goalNudge, second]);
  assert.deepEqual(f.source.inbox.nextTurn.map(item => item.id), [first.id, second.id, newer.id]);
  await fence(f, [first, second]);
  assert.deepEqual(f.source.inbox.nextTurn.map(item => item.id), [first.id, second.id, newer.id], 'repeated claim restoration is idempotent');
  await f.relay.migrate(f.source);
  assert.equal(f.source.inbox.nextTurn.length, 0, 'source input is removed only after successor commit');
  assert.match(f.successor().inbox.nextStep[0].content[0].text, /First claimed constraint/);
});

test('prepare at 85 is durable without disarming or creating a conversation', async t => {
  const f = await fixture(t, {attempts: 85});
  f.relay.observe(f.source);
  await Promise.all([...f.relay.operations]);
  const saved = f.relay.records.get(f.source.id);
  assert.equal(saved.phase, 'prepared');
  assert.ok((await readFile(saved.handoffPath, 'utf8')).length > 50);
  assert.equal(f.goals.get(f.source.id).activation, 'armed');
  assert.equal(f.created.length, 0);
});

test('rollover waits for owned jobs and subagents and preserves model, preset, permissions and remaining goal budget', async t => {
  const f = await fixture(t);
  await fence(f);
  f.jobData.push({id: 'job-1', owner: f.source.id, status: 'running'});
  await f.relay.migrate(f.source);
  assert.equal(f.created.length, 0);
  f.jobData[0].status = 'completed'; f.activity([{kind: 'subagent'}]);
  await f.relay.migrate(f.source);
  assert.equal(f.created.length, 0);
  assert.equal(f.jobReads.length, 0, 'no consuming result read while another owned activity is live');
  f.activity([]);
  await f.relay.migrate(f.source);
  const saved = f.relay.records.get(f.source.id), successor = f.successor();
  assert.equal(saved.phase, 'sent');
  assert.equal(successor.wakeups, 1);
  assert.equal(successor.options.maxTokens, 4096);
  assert.deepEqual(successor.selection, f.source.model.current());
  assert.equal(successor.session.permission, 'danger-full-access');
  assert.equal(f.goals.get(successor.id).maxGoalRounds, 17);
  assert.equal(f.created[0].cwd, 'C:/effective-project');
  assert.equal(f.created[0].agentPreset, 'coding');
  assert.match(successor.inbox.nextStep[0].content[0].text, /result of job-1/);
  assert.deepEqual(f.jobReads, [{id: 'job-1', caller: f.source.id}]);
  await f.relay.migrate(f.source);
  assert.equal(f.created.length, 1); assert.equal(successor.wakeups, 1);
});

test('unowned or foreign jobs neither block migration nor get collected as source results', async t => {
  const f = await fixture(t);
  await fence(f);
  f.jobData.push({id: 'daemon', status: 'running'}, {id: 'foreign-running', owner: 'session-someone-else', status: 'running'},
    {id: 'foreign-complete', owner: 'session-someone-else', status: 'completed'});
  await f.relay.migrate(f.source);
  assert.equal(f.relay.records.get(f.source.id).phase, 'sent');
  assert.equal(f.created.length, 1);
  assert.deepEqual(f.jobReads, []);
});

test('a completed goal captured after preparation is not revived', async t => {
  const f = await fixture(t, {attempts: 85});
  await f.relay.checkpoint(f.source);
  f.goals.set(f.source.id, {...f.goals.get(f.source.id), revision: 2, phase: 'complete', activation: 'disarmed'});
  f.source.session.attempts = 90;
  await fence(f);
  await f.relay.migrate(f.source);
  const saved = f.relay.records.get(f.source.id);
  assert.equal(saved.goal.phase, 'complete');
  assert.equal(f.goals.has(saved.successorId), false);
});

for (const phase of ['complete', 'paused', 'blocked']) {
  test(`a goal changed to ${phase} while waiting for a job is refreshed before migration`, async t => {
    const f = await fixture(t);
    await fence(f);
    f.jobData.push({id: 'finishing-job', owner: f.source.id, status: 'running'});
    await f.relay.migrate(f.source);
    f.goals.set(f.source.id, {...f.goals.get(f.source.id), revision: 2, phase, activation: 'disarmed', objective: 'LATEST_GOAL: respect the revised scope'});
    f.jobData[0].status = 'completed';
    await f.relay.migrate(f.source);
    const saved = f.relay.records.get(f.source.id);
    assert.equal(saved.goal.phase, phase);
    assert.equal(saved.goal.revision, 2);
    assert.equal(f.goals.has(saved.successorId), false, 'old armed state cannot override a newer human goal change');
    assert.match(f.successor().inbox.nextStep[0].content[0].text, /LATEST_GOAL/);
  });
}

test('a newer armed goal edit carries its current objective and revised remaining cap', async t => {
  const f = await fixture(t);
  await fence(f);
  f.goals.set(f.source.id, {...f.goals.get(f.source.id), revision: 2, activation: 'armed', objective: 'Only finish the revised task', roundsStarted: 6, maxGoalRounds: 8});
  await f.relay.migrate(f.source);
  const carried = f.goals.get(f.successor().id);
  assert.equal(carried.objective, 'Only finish the revised task');
  assert.equal(carried.maxGoalRounds, 2);
});

test('failure after reserving a successor retries the persisted identity without duplicate handoff', async t => {
  const f = await fixture(t);
  await fence(f);
  const original = f.ctx.sessionController.create;
  f.ctx.sessionController.create = async request => {await original(request); throw Error('simulated interruption after creation');};
  await assert.rejects(f.relay.migrate(f.source), /simulated interruption/);
  const id = f.relay.records.get(f.source.id).successorId;
  f.ctx.sessionController.create = original;
  await f.relay.migrate(f.source);
  assert.equal(f.relay.records.get(f.source.id).successorId, id);
  assert.equal(f.created.length, 1);
  assert.equal(f.agents.get(id).inbox.nextStep.length, 1);
});

test('custom permissions fail closed before the successor wakes', async t => {
  const f = await fixture(t, {custom: true});
  await fence(f);
  await assert.rejects(f.relay.migrate(f.source), /Custom permission/);
  assert.equal(f.successor().wakeups, 0);
});

test('a failed checkpoint restores already claimed input in order and never admits a request', async t => {
  const f = await fixture(t);
  f.relay.atomic = async () => {throw Error('disk full');};
  const first = input('Critical latest constraint'), second = input('Second constraint'), newer = input('Already queued newer input');
  f.source.inbox.append('next-turn', newer);
  assert.equal((await fence(f, [first, second])).kind, 'reject');
  assert.deepEqual(f.source.inbox.nextTurn.map(item => item.id), [first.id, second.id, newer.id]);
  assert.equal(f.created.length, 0);
});

test('large completed job output is bounded and redacted in both handoff artifacts', async t => {
  const f = await fixture(t);
  await fence(f);
  f.jobData.push({id: 'big-job', owner: f.source.id, status: 'completed'});
  f.jobResults.set('big-job', {
    chunks: [{text: `START_JOB_LOG\n${'ordinary output\n'.repeat(90_000)}ERROR_JOB: C:/project/parser.js:73 invalid state\n${'ordinary output\n'.repeat(90_000)}Tests: 21 passed, 0 failed\nExit code: 0`}],
    result: {access_token: 'RAW_JOB_SECRET', password: 'RAW_JOB_PASSWORD', exitCode: 0, output: 'FINAL_JOB_RESULT'},
  });
  await f.relay.migrate(f.source);
  const saved = f.relay.records.get(f.source.id);
  const markdown = await readFile(saved.handoffPath, 'utf8');
  const persisted = await readFile(f.relay.path(f.source.id), 'utf8');
  assert.ok(!persisted.includes('RAW_JOB_SECRET') && !persisted.includes('RAW_JOB_PASSWORD'), 'cached job evidence must also be redacted before persistence');
  assert.ok(markdown.length + saved.prompt.length <= 60_000, `combined artifacts exceed cap: ${markdown.length + saved.prompt.length}`);
  for (const artifact of [markdown, saved.prompt]) {
    assert.match(artifact, /ERROR_JOB/);
    assert.match(artifact, /Tests: 21 passed, 0 failed/);
    assert.match(artifact, /FINAL_JOB_RESULT/);
    assert.ok(!artifact.includes('RAW_JOB_SECRET'));
    assert.ok(!artifact.includes('RAW_JOB_PASSWORD'));
  }
});

test('a consuming completed-job result survives a later target failure and retry', async t => {
  const f = await fixture(t);
  await fence(f);
  f.jobData.push({id: 'once-only-job', owner: f.source.id, status: 'completed'});
  f.jobResults.set('once-only-job', {chunks: [{text: 'ONE_SHOT_OUTPUT: file verified'}], result: {output: 'ONE_SHOT_TERMINAL_RESULT', exitCode: 0}});
  const create = f.ctx.sessionController.create;
  f.ctx.sessionController.create = async () => {throw Error('temporary target creation failure');};
  await assert.rejects(f.relay.migrate(f.source), /temporary target creation failure/);
  f.ctx.sessionController.create = create;
  await f.relay.migrate(f.source);
  const saved = f.relay.records.get(f.source.id), markdown = await readFile(saved.handoffPath, 'utf8');
  for (const artifact of [saved.prompt, markdown]) {
    assert.match(artifact, /ONE_SHOT_OUTPUT/);
    assert.match(artifact, /ONE_SHOT_TERMINAL_RESULT/);
  }
});

test('forwarding keeps attachments and original ids and deduplicates queued and logged input', async t => {
  const f = await fixture(t);
  await fence(f); await f.relay.migrate(f.source);
  const successor = f.successor();
  const request = message({source: {kind: 'user'}, content: [{type: 'text', text: 'New instruction'}, {type: 'image', data: 'sample', mimeType: 'image/png'}]});
  const before = successor.wakeups;
  assert.equal((await fence(f, [request])).kind, 'reject');
  const forwarded = successor.inbox.nextTurn.find(item => item.id === request.id);
  assert.ok(forwarded, 'the durable original id makes retry deduplication possible');
  assert.deepEqual(forwarded.content, request.content);
  await fence(f, [request]);
  assert.equal(successor.wakeups, before + 1, 'same input already in inbox does not wake twice');
  successor.inbox.remove(request.id); successor.history.push(forwarded);
  await fence(f, [request]);
  assert.equal(successor.wakeups, before + 1, 'same input in history is not enqueued again');
});

test('failed forwarding restores the source claim and partial retries do not duplicate delivered input', async t => {
  const f = await fixture(t);
  await fence(f); await f.relay.migrate(f.source);
  const successor = f.successor(), first = input('FIRST_FORWARDED'), second = input('SECOND_FORWARDED'), newer = input('NEWER_INPUT');
  f.source.inbox.append('next-turn', newer);
  const followup = successor.followup;
  let failed = false;
  successor.followup = item => {
    if (!failed && item.id === second.id) {failed = true; throw Error('forward failed on second message');}
    return followup(item);
  };
  const before = successor.wakeups;
  assert.equal((await fence(f, [first, second])).kind, 'reject');
  assert.deepEqual(f.source.inbox.nextTurn.map(item => item.id), [first.id, second.id, newer.id]);
  assert.match(f.relay.records.get(f.source.id).error, /forward failed/);
  successor.followup = followup;
  await fence(f, [first, second]);
  assert.equal(successor.wakeups, before + 2, 'each input wakes once across a partial failure');
  assert.equal(successor.inbox.nextTurn.filter(item => item.id === first.id).length, 1);
  assert.equal(successor.inbox.nextTurn.filter(item => item.id === second.id).length, 1);
});

test('synthetic goal nudges are never forwarded from an old session', async t => {
  const f = await fixture(t);
  await fence(f); await f.relay.migrate(f.source);
  const successor = f.successor(), before = successor.wakeups;
  await fence(f, ['goal', 'goal/change', 'goal-change'].map(kind => message({source: {kind}, content: [{type: 'text', text: 'old goal nudge'}]})));
  assert.equal(successor.wakeups, before);
});

test('persisted sent-but-not-activated state wakes the same successor after an actual service reload', async t => {
  const f = await fixture(t);
  await fence(f);
  f.relay.activate = async () => {throw Error('crash before wakeup');};
  await assert.rejects(f.relay.migrate(f.source), /crash before wakeup/);
  const saved = f.relay.records.get(f.source.id), successor = f.successor();
  assert.equal(saved.phase, 'sent'); assert.equal(successor.wakeups, 0);
  await f.relay.dispose();
  const reloaded = await f.load();
  assert.equal(reloaded.records.get(f.source.id).successorId, successor.id);
  reloaded.tick(); await Promise.all([...reloaded.operations]);
  assert.equal(successor.wakeups, 1);
  assert.equal(reloaded.records.get(f.source.id).activated, true);
  assert.equal(f.created.length, 1);
});

test('crash recovery re-wakes the persisted kickoff identity without duplicating queued or logged input', async t => {
  const f = await fixture(t);
  await fence(f);
  const save = f.relay.save.bind(f.relay);
  let failed = false;
  f.relay.save = async saved => {
    if (!failed && saved.phase === 'sent' && saved.activated === true) {failed = true; throw Error('crash after durable kickoff');}
    return save(saved);
  };
  await assert.rejects(f.relay.migrate(f.source), /crash after durable kickoff/);
  const successor = f.successor();
  assert.equal(successor.wakeups, 1);
  assert.equal(kickoff(successor).length, 1);
  const canonicalId = kickoff(successor)[0].id;
  await f.relay.dispose();
  const reloaded = await f.load();
  reloaded.tick(); await Promise.all([...reloaded.operations]);
  // Cold native agents resume idle. Recovery must explicitly wake the saved
  // canonical message; a second wake call must not create a second task input.
  assert.equal(successor.wakeups, 2);
  assert.equal(kickoff(successor).length, 1);
  assert.equal(kickoff(successor)[0].id, canonicalId);
  assert.equal(successor.inbox.nextStep.filter(item => item.source?.part === 'checkpoint').length, 1);
  assert.equal(f.created.length, 1);
  assert.equal(reloaded.records.get(f.source.id).activated, true);
  const logged = kickoff(successor)[0];
  successor.inbox.remove(logged.id); successor.history.push(logged);
  await reloaded.activate(reloaded.records.get(f.source.id), successor);
  assert.equal(successor.wakeups, 2, 'logged kickoff is deduplicated as well as pending kickoff');
});

test('retrying an activation commit in the same process never re-wakes its queued kickoff', async t => {
  const f = await fixture(t);
  await fence(f);
  const save = f.relay.save.bind(f.relay);
  let failed = false;
  f.relay.save = async saved => {
    if (!failed && saved.phase === 'sent' && saved.activated === true) {failed = true; throw Error('activation commit interrupted');}
    return save(saved);
  };
  await assert.rejects(f.relay.migrate(f.source), /activation commit interrupted/);
  const successor = f.successor(), canonicalId = kickoff(successor)[0].id;
  await f.relay.activate(f.relay.records.get(f.source.id), successor);
  assert.equal(successor.wakeups, 1);
  assert.equal(kickoff(successor).length, 1);
  assert.equal(kickoff(successor)[0].id, canonicalId);
  assert.equal(f.relay.records.get(f.source.id).activated, true);
});

test('disabled mode admits untouched sessions, freezes pending migrations and persists across reload', async t => {
  const f = await fixture(t, {config: {enabled: false, models: ['xingchi/gpt-6.1-sol']}});
  let entered = 0;
  const next = async () => {entered++; return {kind: 'enter'};};
  const request = input('ordinary input while disabled');
  assert.equal((await f.relay.preStep({agent: f.source, messages: [request]}, next)).kind, 'enter');
  f.relay.observe(f.source); f.relay.tick();
  assert.equal(entered, 1); assert.equal(f.relay.records.size, 0); assert.equal(f.created.length, 0);
  f.relay.enabled = true;
  await fence(f);
  await f.relay.control('disable');
  await f.relay.migrate(f.source);
  assert.equal(f.created.length, 0);
  await f.relay.dispose();
  const reloaded = await f.load();
  assert.equal(reloaded.enabled, false);
  reloaded.tick(); assert.equal(reloaded.operations.size, 0);
  await reloaded.control('enable'); await Promise.all([...reloaded.operations]);
  assert.equal(reloaded.records.get(f.source.id).phase, 'sent');
  assert.equal(f.created.length, 1);
});

test('an already relayed source stays fenced and forwards new input even if automatic rollover is disabled', async t => {
  const f = await fixture(t);
  await fence(f); await f.relay.migrate(f.source);
  await f.relay.control('disable');
  const request = input('New explicit input for the successor');
  assert.equal((await fence(f, [request])).kind, 'reject');
  assert.ok(f.successor().inbox.nextTurn.some(item => item.id === request.id));
});

test('grouped relay keeps Workspace membership and independently restores the effective directory before delivery', async t => {
  const f = await fixture(t, {grouped: true});
  const set = f.ctx.workingDirectory.set;
  let restored = 0;
  f.ctx.workingDirectory.set = async (agent, cwd) => {
    assert.equal(agent.wakeups, 0);
    assert.equal(agent.inbox.nextStep.length, 0, 'directory is restored before handoff delivery');
    restored++;
    await set(agent, cwd);
  };
  await fence(f); await f.relay.migrate(f.source);
  const successor = f.successor();
  assert.deepEqual(f.created[0], {workspaceId: 'workspace-source', sessionId: successor.id, agentPreset: 'coding'});
  assert.equal(successor.session.header.cwd, 'C:/project', 'the durable header remains anchored to the Workspace');
  assert.equal(f.ctx.workingDirectory.get(successor.session), 'C:/effective-project');
  assert.ok(f.workspaces.get('workspace-source').sessionIds.includes(successor.id));
  assert.equal(f.relay.records.get(f.source.id).workspaceId, 'workspace-source');
  assert.equal(restored, 1);
  successor.session.effectiveCwd = 'C:/later-human-directory';
  await fence(f, [input('Continue with this new instruction')]);
  assert.equal(restored, 1, 'forwarding cannot reset a later directory change');
  assert.equal(f.ctx.workingDirectory.get(successor.session), 'C:/later-human-directory');
});

test('an explicitly ungrouped source stays ungrouped even when a registered Workspace has the same path', async t => {
  const f = await fixture(t);
  f.makeWorkspace('matching-path', 'C:/effective-project');
  await fence(f); await f.relay.migrate(f.source);
  assert.equal(f.created[0].cwd, 'C:/effective-project');
  assert.equal(f.created[0].workspaceId, undefined);
  assert.equal(f.relay.records.get(f.source.id).workspaceId, null);
  assert.deepEqual(f.workspaces.get('matching-path').sessionIds, []);
});

test('Workspace membership is refreshed at the final checkpoint after preparation', async t => {
  const f = await fixture(t, {grouped: true});
  await f.relay.checkpoint(f.source);
  f.workspaces.get('workspace-source').sessionIds = [];
  f.source.session.header.cwd = 'C:/other-project';
  f.makeWorkspace('workspace-latest', 'C:/other-project', [f.source.id]);
  await fence(f); await f.relay.migrate(f.source);
  assert.equal(f.created[0].workspaceId, 'workspace-latest');
  assert.equal(f.successor().session.header.cwd, 'C:/other-project');
  assert.equal(f.ctx.workingDirectory.get(f.successor().session), 'C:/effective-project');
});

test('interrupted Workspace attachment and directory restoration reuse one successor and wake only after both succeed', async t => {
  const f = await fixture(t, {grouped: true});
  await fence(f);
  const workspace = f.workspaces.get('workspace-source'), attach = workspace.attachSession;
  let failAttachment = true;
  workspace.attachSession = async id => {
    if (failAttachment) {failAttachment = false; throw Error('attachment interrupted');}
    return attach(id);
  };
  await assert.rejects(f.relay.migrate(f.source), /attachment interrupted/);
  assert.equal(f.successor().wakeups, 0);
  const set = f.ctx.workingDirectory.set;
  f.ctx.workingDirectory.set = async () => {throw Error('directory interrupted');};
  await assert.rejects(f.relay.migrate(f.source), /directory interrupted/);
  assert.equal(f.successor().wakeups, 0);
  assert.equal(f.successor().inbox.nextStep.length, 0);
  f.ctx.workingDirectory.set = set;
  await f.relay.migrate(f.source);
  assert.equal(f.created.length, 1);
  assert.equal(f.successor().wakeups, 1);
  assert.ok(workspace.sessionIds.includes(f.successor().id));
});

test('startup repairs only proven legacy relay chains, in either record order, without creating or waking Agents', async t => {
  const f = await fixture(t, {grouped: true});
  const middle = f.makeAgent('session-middle'), terminal = f.makeAgent('session-terminal');
  const record = (sessionId, successorId) => ({version: 1, sessionId, successorId, phase: 'sent', activated: true});
  await f.relay.save(record(middle.id, terminal.id));
  await f.relay.save(record(f.source.id, middle.id));
  // A reversed Map exercises a second pass independently of filesystem order.
  f.relay.records = new Map([...f.relay.records].reverse().sort(([a], [b]) => a === middle.id ? -1 : b === middle.id ? 1 : 0));
  await f.relay.repairWorkspaces();
  const workspace = f.workspaces.get('workspace-source');
  assert.ok(workspace.sessionIds.includes(middle.id));
  assert.ok(workspace.sessionIds.includes(terminal.id));
  assert.equal(f.attachments.length, 2);
  assert.equal(f.created.length, 0);
  assert.equal(middle.wakeups + terminal.wakeups, 0);
  const reloaded = await f.load();
  assert.equal(reloaded.records.get(middle.id).workspaceId, workspace.id);
  assert.equal(f.attachments.length, 2, 'successful legacy repair is persisted and does not run again');
  // A later deliberate ungrouping must not be undone on another reload.
  workspace.sessionIds = workspace.sessionIds.filter(id => id !== terminal.id);
  await f.load();
  assert.ok(!workspace.sessionIds.includes(terminal.id));
});

test('legacy repair preserves other groups and skips archives, unrelated sessions, and new explicitly ungrouped records', async t => {
  const f = await fixture(t, {grouped: true});
  const foreign = f.makeAgent('session-foreign'), archived = f.makeAgent('session-archived');
  const unrelated = f.makeAgent('session-unrelated'), explicit = f.makeAgent('session-explicit');
  const other = f.makeWorkspace('workspace-other', 'C:/project', [foreign.id]);
  f.ctx.workspaceRegistry.archivedSessionIds.push(archived.id);
  for (const successor of [foreign, archived, explicit]) {
    // Give each independent proof of a grouped source.
    const origin = f.makeAgent(`source-${successor.id}`);
    f.workspaces.get('workspace-source').sessionIds.push(origin.id);
    await f.relay.save({version: 1, sessionId: origin.id, successorId: successor.id, phase: 'sent', activated: true,
      ...(successor === explicit ? {workspaceId: null} : {})});
  }
  await f.load();
  assert.deepEqual(other.sessionIds, [foreign.id]);
  for (const successor of [foreign, archived, unrelated, explicit]) {
    assert.ok(!f.workspaces.get('workspace-source').sessionIds.includes(successor.id));
    assert.equal(successor.wakeups, 0);
  }
  assert.equal(f.attachments.length, 0);
  assert.equal(f.created.length, 0);
});

test('legacy repair refuses mismatched or missing headers and does not guess a Workspace from cwd', async t => {
  const f = await fixture(t, {grouped: true});
  const wrong = f.makeAgent('session-wrong-path', 0, 'C:/different-project');
  const origin = f.makeAgent('session-ungrouped-origin'), orphan = f.makeAgent('session-orphan');
  await f.relay.save({version: 1, sessionId: f.source.id, successorId: wrong.id, phase: 'sent', activated: true});
  await f.relay.save({version: 1, sessionId: 'source-missing-target', successorId: 'session-missing', phase: 'sent', activated: true});
  f.workspaces.get('workspace-source').sessionIds.push('source-missing-target');
  await f.relay.save({version: 1, sessionId: origin.id, successorId: orphan.id, phase: 'sent', activated: true});
  await f.load();
  assert.equal(f.attachments.length, 0);
  assert.equal(f.created.length, 0);
  assert.equal(wrong.wakeups + orphan.wakeups, 0);
  assert.ok(f.warnings.some(text => text.includes('session cwd differs')));
  assert.ok(f.warnings.some(text => text.includes('session header missing')));
});

test('committed successor regrouping is preserved on forwarding even if the source Workspace was deleted', async t => {
  const f = await fixture(t, {grouped: true});
  await fence(f); await f.relay.migrate(f.source);
  const successor = f.successor();
  f.workspaces.delete('workspace-source');
  const other = f.makeWorkspace('workspace-other', 'C:/project', [successor.id]);
  await fence(f, [input('A new explicit message after regrouping')]);
  assert.deepEqual(other.sessionIds, [successor.id]);
  assert.equal(f.created.length, 1);
  assert.equal(f.relay.records.get(f.source.id).error, undefined);
});

test('subagent sessions and other model routes are not enrolled', async t => {
  const f = await fixture(t);
  let entered = 0;
  const next = async () => {entered++; return {kind: 'enter'};};
  f.source.session.header.origin = 'subagent';
  await f.relay.preStep({agent: f.source, messages: []}, next);
  delete f.source.session.header.origin;
  f.source.model.current = () => ({provider: 'different-provider', model: 'different-model'});
  await f.relay.preStep({agent: f.source, messages: []}, next);
  assert.equal(entered, 2);
  assert.equal(f.relay.records.size, 0);
});
