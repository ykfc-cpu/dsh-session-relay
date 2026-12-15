import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SessionRelayRemote} from '../lib/remote.js';
import {apply, modelTool} from '../lib/index.js';

const require = createRequire(import.meta.url);
const {Context} = createRequire(require.resolve('@deepseek-ai/dsh-typert-protocol'))('@deepseek-ai/cordis');
const signal = new AbortController().signal;

async function fixture(t) {
  const ctx = new Context();
  const calls = [];
  const fiber = ctx.plugin({name: 'remote-test', apply(scope) {
    new SessionRelayRemote(scope, {
      status: () => ({enabled: true, records: []}),
      control: async (...args) => { calls.push(args); return {enabled: false, records: []}; },
      updateSettings: async (...args) => { calls.push(['updateSettings', ...args]); return {enabled: false, records: []}; },
    });
  }});
  await fiber.await();
  t.after(() => ctx.fiber.dispose());
  const receiver = principal => ctx.extend({invocation: {peer: {principal}}}).get('sessionRelayRemote');
  return {ctx, calls, fiber, owner: receiver({kind: 'owner'}), outsider: receiver({kind: 'test-nonowner'})};
}

test('real Cordis derived receivers preserve owner identity and control arguments', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.owner.status(signal), {enabled: true, records: []});
  assert.deepEqual(await f.owner.control({action: 'disable'}, signal), {enabled: false, records: []});
  assert.deepEqual(f.calls, [['disable', undefined]]);
  assert.throws(() => f.outsider.status(signal), {code: 'session-relay/forbidden'});
  assert.throws(() => f.outsider.control({action: 'enable'}, signal), {code: 'session-relay/forbidden'});
  assert.throws(() => f.outsider.control({action: 'addModel', model: 'foo'}, signal), {code: 'session-relay/forbidden'});
  assert.throws(() => f.owner.control({action: 'removeModel', model: 42}, signal), {code: 'session-relay/invalid-command'});
  assert.throws(() => f.ctx.get('sessionRelayRemote').status(signal), {code: 'session-relay/forbidden'});
  assert.equal(f.calls.length, 1);
  await f.fiber.dispose();
  assert.equal(f.ctx.get('sessionRelayRemote'), undefined);
});

test('Remote validates missing and malformed commands and honors cancellation', async t => {
  const f = await fixture(t);
  for (const command of [undefined, null, [], {}, {action: 'wat'}, {action: 'retry'}, {action: 'retry', sessionId: ''},
    {action: 'retry', sessionId: 1}, {action: 'enable', extra: true}]) {
    assert.throws(() => f.owner.control(command, signal), {code: 'session-relay/invalid-command'});
  }
  const aborted = AbortSignal.abort(new Error('cancelled'));
  assert.throws(() => f.owner.status(aborted), /cancelled/);
  assert.throws(() => f.owner.control({action: 'enable'}, aborted), /cancelled/);
  assert.equal(f.calls.length, 0);
});

test('Remote 校验并转发整体模型勾选名单', async t => {
  const f = await fixture(t);
  for (const command of [{action: 'setModels'}, {action: 'setModels', models: 'local/A'}, {action: 'setModels', models: [42]},
    {action: 'setModels', models: ['local/A'], extra: true}]) {
    assert.throws(() => f.owner.control(command, signal), {code: 'session-relay/invalid-command'});
  }
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.owner.control({action: 'setModels', models: ['local/A', 'local/B']}, signal), {enabled: true, records: []});
  assert.deepEqual(f.calls, [['updateSettings', 'setModels', ['local/A', 'local/B']]]);
});

test('actual apply installs a lifecycle-managed Remote without connection or webServer', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-relay-remote-'));
  const ctx = new Context();
  ctx.provide('sessionProjections', {register: async () => ({stateOf: () => ({attempts: 0})})});
  ctx.provide('agents', {list: () => []});
  ctx.provide('typertGateway', {});
  ctx.provide('workspaceRegistry', {list: () => [], archivedSessionIds: []});
  t.after(async () => { await ctx.fiber.dispose(); await rm(directory, {recursive: true, force: true}); });
  const fiber = ctx.plugin({name: 'actual-relay-test', apply: scope => apply(scope, {stateDirectory: directory})});
  await fiber.await();
  const owner = ctx.extend({invocation: {peer: {principal: {kind: 'owner'}}}}).get('sessionRelayRemote');
  assert.ok(owner, 'Gateway injection must provide the Remote service');
  assert.equal(owner.status(signal).enabled, true);
  const tool = modelTool(ctx.get('sessionRelay'));
  const model = 'test/new-model';
  const listed = await tool.execute({action: 'list'});
  assert.deepEqual(listed.catalog, []);
  const original = {models: listed.models, providers: listed.providers, allModels: listed.allModels};
  const added = await owner.control({action: 'addModel', model}, signal);
  assert.deepEqual(added.models, [...original.models, model]);
  await assert.rejects(owner.control({action: 'addModel', model}, signal), {code: 'session-relay/model-update'});
  await assert.rejects(tool.execute({action: 'add', model}), /已在/);
  assert.deepEqual(await tool.execute({action: 'remove', model}), original);
  assert.deepEqual((await tool.execute({action: 'add', model})).models, added.models);
  assert.deepEqual((await owner.control({action: 'removeModel', model}, signal)).models, original.models);
  assert.deepEqual((await tool.execute({action: 'set', models: [model]})).models, [model]);
  assert.deepEqual((await tool.execute({action: 'set', models: original.models})).models, original.models);
  assert.equal((await owner.control({action: 'disable'}, signal)).enabled, false);
  assert.equal((await owner.control({action: 'enable'}, signal)).enabled, true);
  await fiber.dispose();
  assert.equal(ctx.get('sessionRelayRemote'), undefined);
  assert.equal(ctx.get('sessionRelay'), undefined);
});

test('actual apply handles normalized upstream limits through the real Cordis error and pre-step waterfalls', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-relay-error-'));
  const ctx = new Context(), flushes = [];
  const source = {id: 'session-early-limit', status: 'running',
    session: {id: 'session-early-limit', header: {cwd: 'C:/project'}, deriveMessages: () => []},
    model: {current: () => ({provider: 'magpie-responses', model: 'xingchi/gpt-6.1-sol'})},
    inbox: {nextStep: [], nextTurn: [], prepend(target, message) {this.nextTurn.unshift(message);}},
  };
  ctx.provide('sessionProjections', {register: async () => ({stateOf: () => ({attempts: 80})})});
  ctx.provide('agents', {list: () => [source], get: id => id === source.id ? source : undefined});
  ctx.provide('sessions', {flush: async session => {flushes.push(session.id);}});
  ctx.provide('workingDirectory', {get: () => 'C:/project'});
  ctx.provide('workspaceRegistry', {list: () => [], archivedSessionIds: []});
  t.after(async () => {await ctx.fiber.dispose(); await rm(directory, {recursive: true, force: true});});
  const fiber = ctx.plugin({name: 'actual-relay-error-test', apply: scope => apply(scope, {stateDirectory: directory, models: ['xingchi/gpt-6.1-sol']})});
  await fiber.await();
  const relay = ctx.get('sessionRelay');
  let delegated = 0;
  const next = async () => {delegated++; return {kind: 'retry'};};
  const payload = {agent: source, turn: 2, step: 48, provider: 'magpie-responses', retryPolicy: undefined, signal};
  assert.deepEqual(await ctx.waterfall('agent/request-error', {...payload,
    failure: {code: 'RATE_LIMIT', status: 429, message: 'Slow down'}}, next), {kind: 'retry'});
  assert.equal(delegated, 1);
  assert.equal(relay.records.size, 0);
  assert.equal(await ctx.waterfall('agent/request-error', {...payload,
    failure: {code: 'INVALID_REQUEST', status: 400,
      message: 'magpie-responses API error (400): {"code":"session_turn_limit_exceeded","type":"invalid_request_error"}'}}, next), undefined);
  assert.equal(delegated, 1, 'the prepended relay listener owns only the explicit limit');
  const record = JSON.parse(await readFile(relay.path(source.id), 'utf8'));
  assert.equal(record.phase, 'waiting');
  assert.equal(record.attempts, 80);
  assert.deepEqual(flushes, [source.id]);
  let admitted = false;
  assert.deepEqual(await ctx.waterfall('agent/pre-step', {...payload, messages: [], modelSelection: source.model.current()},
    async () => {admitted = true; return {kind: 'enter', messages: []};}), {kind: 'reject'});
  assert.equal(admitted, false, 'pending early handoff fences the next real pre-step event');
  await fiber.dispose();
  assert.equal(ctx.get('sessionRelay'), undefined);
});
