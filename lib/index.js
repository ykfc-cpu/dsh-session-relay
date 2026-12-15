import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createUserMessage } from '@deepseek-ai/dsh-llm/message';
import { SessionRelay, foldAttempts } from './relay.js';
import { applySessionIdentity } from './identity.js';
import { SessionRelayRemote } from './remote.js';

export const name = 'dsh-session-relay';
// `llm` is optional but declared, so the model picker can read the host catalog.
export const inject = ['agents', 'sessions', 'sessionProjections', 'sessionController', 'workingDirectory', 'workspaceRegistry', 'llm'];

export function modelTool(relay) {
  return {
    name: 'session_relay_models',
    description: 'List the host model catalog with the current relay selection, replace the whole selection, or add/remove one exact ID on user request. Changes affect all sessions using this relay, leaving DSH models unchanged.',
    parameters: {type: 'object', properties: {action: {type: 'string', enum: ['list', 'add', 'remove', 'set']}, model: {type: 'string'}, models: {type: 'array', items: {type: 'string'}}}, required: ['action'], additionalProperties: false},
    async execute({action, model, models}) {
      if (action === 'list') return {...relay.modelList(), catalog: (await relay.refreshCatalog()).models};
      if (action === 'set') return relay.updateSettings('setModels', models);
      if (action !== 'add' && action !== 'remove') throw new Error('Unknown model action');
      return relay.updateSettings(`${action}Model`, model);
    },
    output: {schema: {type: 'object', properties: {models: {type: 'array', items: {type: 'string'}}, providers: {type: 'array', items: {type: 'string'}}, allModels: {type: 'boolean'},
      catalog: {type: 'array', items: {type: 'object', properties: {provider: {type: 'string'}, providerName: {type: 'string'}, model: {type: 'string'}, name: {type: 'string'}}, required: ['provider', 'model', 'name'], additionalProperties: false}}},
      required: ['models', 'providers', 'allModels'], additionalProperties: false},
      render: (_, value) => [{type: 'text', text: JSON.stringify(value)}]},
  };
}

export function isSessionTurnLimitFailure(failure) {
  return failure?.code === 'session_turn_limit_exceeded' ||
    (typeof failure?.message === 'string' && /(?:^|[^a-zA-Z0-9_])session_turn_limit_exceeded(?:$|[^a-zA-Z0-9_])/.test(failure.message));
}

export async function handleRequestError(relay, payload, next) {
  if (!relay.enabled || !relay.eligible(payload.agent)) return next();
  const providerTurnLimit = !payload.signal?.aborted && isSessionTurnLimitFailure(payload.failure);
  if (!providerTurnLimit && relay.attempts(payload.agent) < relay.config.rolloverAt) return next();
  await relay.preStep({...payload, messages: []}, () => Promise.resolve({kind: 'reject'}), providerTurnLimit);
  // End this retry series. The idle boundary will start a fresh conversation.
  return undefined;
}

export async function apply(ctx, config = {}) {
  const projection = await ctx.sessionProjections.register({
    key: 'sessionRelayAttempts', stateVersion: 1,
    stateSchema: z.object({attempts: z.number().int().nonnegative()}),
    init: () => ({attempts: 0}), apply: foldAttempts,
  });
  const relay = new SessionRelay(ctx, {
    directory: config.stateDirectory ?? join(homedir(), '.dsh', 'session-relay'),
    projection, createMessage: createUserMessage, config,
  });
  await relay.init();
  // Warm the picker; the host registry may still be registering adapters, so failures stay advisory.
  void relay.refreshCatalog();
  // A public service is also useful to other locally installed plugins and diagnostics.
  ctx.provide('sessionRelay', relay);
  ctx.inject(['tools'], scope => { scope.tools.register(modelTool(relay)); });
  ctx.on('llm/adapters-updated', () => relay.invalidateCatalog());
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    applySessionIdentity(request, headers, config);
    return next();
  });
  ctx.on('agent/pre-step', (payload, next) => relay.preStep(payload, next), {prepend: true});
  ctx.on('agent/request-error', (payload, next) => handleRequestError(relay, payload, next), {prepend: true});
  ctx.on('session/event', (session, event) => {
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      const agent = ctx.agents.get(session.id);
      if (agent) relay.observe(agent);
    }
  });
  ctx.on('agent/created', ({agent}) => relay.observe(agent));
  ctx.on('agent/status', ({status}) => { if (status === 'idle') relay.tick(); });
  ctx.effect(() => {
    const timer = setInterval(() => relay.tick(), 2000);
    timer.unref?.();
    return async () => {clearInterval(timer); await relay.dispose();};
  });
  ctx.inject(['typertGateway'], scope => { new SessionRelayRemote(scope, relay); });
  for (const agent of ctx.agents.list()) relay.observe(agent);
  relay.tick();
  const astra = relay.matches({provider: 'magpie-responses', model: 'xingchi/gpt-6.3-astra'});
  ctx.logger.info(`session-relay 已加载，开关=${relay.enabled}，6.3 接力=${astra}，准备=${relay.config.prepareAt}，切换=${relay.config.rolloverAt}`);
}
