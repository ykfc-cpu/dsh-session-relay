import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildHandoff, summarizeJobResult } from './handoff.js';

const liveJob = job => job.status === 'running' || job.status === 'stopping';
const portable = message => message.source?.kind !== 'goal' && message.source?.kind !== 'goal-change' && message.source?.kind !== 'goal/change';
const allMessages = agent => [...agent.session.deriveMessages(), ...agent.inbox.nextStep, ...agent.inbox.nextTurn];
const safeId = id => {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,180}$/.test(id)) throw new Error('Invalid relay session id');
  return id;
};
const CATALOG_TTL_MS = 15000;
const CATALOG_TIMEOUT_MS = 8000;
const withTimeout = async (promise, label) => {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 读取超时`)), CATALOG_TIMEOUT_MS);
      timer.unref?.();
    })]);
  } finally { clearTimeout(timer); }
};
const modelId = value => {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || id.length > 256 || /[\s\p{Cc}\p{Cf}]/u.test(id)) throw new Error('请输入有效的模型 ID（最多 256 个字符，不含空格）');
  return id;
};
// No packaged model list: the picker projects the host catalog, so a fresh install
// starts empty and never shows ghost entries the host does not actually serve.
export const DEFAULTS = Object.freeze({prepareAt: 85, rolloverAt: 90, hardLimit: 100, providers: [], models: []});

export function relayOptions(config = {}) {
  const options = {...DEFAULTS, ...config};
  for (const key of ['prepareAt', 'rolloverAt', 'hardLimit']) {
    if (!Number.isSafeInteger(options[key]) || options[key] < 1) throw new Error(`Invalid ${key}`);
  }
  if (!(options.prepareAt < options.rolloverAt && options.rolloverAt < options.hardLimit)) throw new Error('Require prepareAt < rolloverAt < hardLimit');
  return options;
}

export function foldAttempts(state, event) {
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state;
  return {...state, attempts: state.attempts + 1};
}

export class SessionRelay {
  constructor(ctx, {directory, projection, createMessage, config = {}}) {
    if (typeof createMessage !== 'function') throw new Error('A canonical createUserMessage factory is required');
    this.message = createMessage;
    this.ctx = ctx;
    this.directory = directory;
    this.projection = projection;
    this.config = relayOptions(config);
    this.modelOverride = undefined;
    this.catalogState = undefined;
    this.catalogPending = undefined;
    this.enabled = config.enabled !== false;
    this.records = new Map();
    this.rolloverRequests = new Set();
    this.locks = new Map();
    this.operations = new Set();
    this.awakened = new Set();
    this.stopped = false;
  }
  async init() {
    await mkdir(this.directory, {recursive: true});
    try {
      const settings = JSON.parse(await readFile(join(this.directory, 'settings.json'), 'utf8'));
      this.enabled = settings.enabled !== false;
      if (Array.isArray(settings.models) && settings.models.every(id => typeof id === 'string')) {
        this.modelOverride = [...new Set(settings.models)];
      }
    }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith('.json') || name === 'settings.json') continue;
      const record = JSON.parse(await readFile(join(this.directory, name), 'utf8'));
      safeId(record.sessionId);
      if (record.version !== 1 || name !== `${record.sessionId}.json`) continue;
      this.records.set(record.sessionId, record);
      if (record.rolloverRequested === true || ['waiting', 'creating'].includes(record.phase)) this.rolloverRequests.add(record.sessionId);
    }
    await this.repairWorkspaces();
  }
  workspaceOf(sessionId) {
    return this.ctx.workspaceRegistry.list().find(workspace => workspace.sessionIds.includes(sessionId));
  }
  targetWorkspace(record) {
    // null means explicitly ungrouped. Only legacy records infer live membership.
    if (!Object.hasOwn(record, 'workspaceId')) return this.workspaceOf(record.sessionId);
    if (record.workspaceId === null) return undefined;
    const workspace = this.ctx.workspaceRegistry.get(record.workspaceId);
    if (!workspace) throw new Error(`Relay workspace no longer exists: ${record.workspaceId}`);
    return workspace;
  }
  async repairWorkspaces() {
    // One-time migration of old cwd-only creations. Attach never loads or wakes
    // an Agent, and the Workspace API independently validates its stored cwd.
    const pending = new Set([...this.records.values()].filter(record => record.phase === 'sent' && !Object.hasOwn(record, 'workspaceId')));
    for (let changed = true; changed && pending.size;) {
      changed = false;
      for (const record of pending) {
        const registry = this.ctx.workspaceRegistry;
        if (registry.archivedSessionIds?.some(id => id === record.sessionId || id === record.successorId) || this.workspaceOf(record.successorId)) {
          pending.delete(record);
          continue;
        }
        const workspace = this.workspaceOf(record.sessionId);
        if (!workspace) continue;
        pending.delete(record);
        try {
          await workspace.attachSession(safeId(record.successorId));
          record.workspaceId = workspace.id;
          await this.save(record);
          changed = true;
          this.ctx.logger?.info?.(`session-relay restored ${record.successorId} to workspace ${workspace.id}`);
        } catch (error) {
          this.ctx.logger?.warn?.(`session-relay workspace repair ${record.successorId}: ${error.message ?? String(error)}`);
        }
      }
    }
  }
  eligible(agent) {
    if (!agent || agent.session.header.origin === 'subagent') return false;
    return this.matches(agent.model.current());
  }
  acceptsProvider(selection) {
    if (selection?.model === 'xingchi/gpt-6.3-astra' && selection.provider !== 'magpie-responses') return false;
    return !!selection && (!this.config.providers?.length || this.config.providers.includes(selection.provider));
  }
  matches(selection) {
    if (!selection?.model) return false;
    // The successor reuses the native request identity, which only magpie-responses provides for Astra.
    if (selection.model === 'xingchi/gpt-6.3-astra' && selection.provider !== 'magpie-responses') return false;
    // An explicit selection is the user's whole intent: it wins over the packaged provider scope.
    if (this.modelOverride !== undefined) return this.modelOverride.includes(selection.model);
    if (this.config.providers?.length && !this.config.providers.includes(selection.provider)) return false;
    // A missing packaged list means "everything the host serves"; an explicit one is a filter.
    return this.config.models === undefined || this.config.models.includes(selection.model);
  }
  modelList() {
    const configured = this.config.models;
    return {models: [...new Set(this.modelOverride ?? configured ?? [])],
      allModels: this.modelOverride === undefined && configured === undefined,
      providers: [...(this.config.providers ?? [])]};
  }
  llmRuntime() {
    // Cordis throws on `ctx.llm` unless this fiber injects it, so read through the
    // non-throwing resolver; the catalog layer reports "not ready" instead of dying.
    try { return this.ctx.get?.('llm') ?? undefined; }
    catch { return undefined; }
  }
  invalidateCatalog() {
    // Keep the last list visible (stale-while-revalidate) instead of flashing a loading state.
    if (this.catalogState) this.catalogState = {...this.catalogState, at: 0};
  }
  // The host owns the model registry; this catalog is only a read-only projection for the picker.
  refreshCatalog() {
    if (this.catalogPending) return this.catalogPending;
    const started = Date.now();
    const pending = (async () => {
      const runtime = this.llmRuntime();
      const providers = [], models = [], failures = [];
      if (typeof runtime?.listProviders !== 'function' || typeof runtime?.listModels !== 'function') {
        return {at: started, providers, models, error: '模型库尚未就绪'};
      }
      for (const info of runtime.listProviders()) {
        const provider = typeof info?.id === 'string' ? info.id : '';
        if (!provider) continue;
        const providerName = typeof info.name === 'string' && info.name ? info.name : provider;
        let listed = [];
        try {
          listed = await withTimeout(runtime.listModels(provider), provider) ?? [];
        } catch (error) {
          const reason = error?.message ?? String(error);
          failures.push(`${provider}: ${reason}`);
          this.ctx.logger?.warn?.(`session-relay catalog ${provider}: ${reason}`);
        }
        providers.push({id: provider, name: providerName});
        const seen = new Set();
        for (const model of listed) {
          const id = typeof model?.id === 'string' ? model.id : '';
          if (!id || seen.has(id)) continue;
          seen.add(id);
          models.push({provider, providerName, model: id, name: typeof model.name === 'string' && model.name ? model.name : id});
        }
      }
      // Only surface an error when nothing at all could be listed, so one offline
      // provider does not hide a healthy catalog.
      return {at: Date.now(), providers, models, ...(models.length || !failures.length ? {} : {error: failures.join('；')})};
    })().then(value => {
      this.catalogState = value;
      return value;
    }, error => {
      // Persist the failure so the picker leaves its loading state instead of spinning forever.
      const value = {...this.catalogState, at: Date.now(), providers: this.catalogState?.providers ?? [],
        models: this.catalogState?.models ?? [], error: error?.message ?? String(error)};
      this.catalogState = value;
      this.ctx.logger?.warn?.(`session-relay catalog: ${value.error}`);
      return value;
    }).finally(() => {
      this.catalogPending = undefined;
    });
    this.catalogPending = pending;
    return pending;
  }
  catalog() {
    // Stale-while-revalidate: status stays synchronous while the picker gets a fresh list.
    if (!this.catalogState || Date.now() - this.catalogState.at > CATALOG_TTL_MS) {
      if (!this.catalogPending) this.refreshCatalog().catch(() => {});
    }
    return this.catalogState ?? {providers: [], models: []};
  }
  updateSettings(action, value) {
    return this.lock('settings:relay', async () => {
      let models = this.modelOverride;
      let enabled = this.enabled;
      if (action === 'enable' || action === 'disable') enabled = action === 'enable';
      else {
        models = this.modelList().models;
        if (action === 'setModels') {
          if (!Array.isArray(value) || value.length > 500) throw new Error('模型名单格式无效');
          models = [...new Set(value.map(modelId))];
        } else {
          const id = modelId(value);
          if (action === 'addModel') {
            if (models.includes(id)) throw new Error('该模型已在接力名单中');
            models.push(id);
          } else if (action === 'removeModel') {
            if (!models.includes(id)) throw new Error('该模型已不在接力名单中');
            models = models.filter(item => item !== id);
          } else throw new Error('Unknown relay action');
        }
      }
      await this.atomic(join(this.directory, 'settings.json'), JSON.stringify({enabled, models}) + '\n');
      this.enabled = enabled;
      this.modelOverride = models;
      return this.modelList();
    });
  }
  attempts(agent) { return this.projection.stateOf(agent.session).attempts; }
  path(id, extension = 'json') { return join(this.directory, `${safeId(id)}.${extension}`); }
  async atomic(path, content) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, content, {encoding: 'utf8', mode: 0o600});
    await rename(temporary, path);
  }
  async save(record) {
    record.updatedAt = new Date().toISOString();
    await this.atomic(this.path(record.sessionId), JSON.stringify(record, null, 2) + '\n');
    this.records.set(record.sessionId, record);
  }
  lock(id, fn) {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(fn);
    this.locks.set(id, task);
    this.operations.add(task);
    task.finally(() => {
      this.operations.delete(task);
      if (this.locks.get(id) === task) this.locks.delete(id);
    }).catch(() => {});
    return task;
  }
  async checkpoint(agent, pending = [], phase, jobResults = []) {
    const existing = this.records.get(agent.id);
    const latestGoal = this.ctx.get('goals')?.get(agent);
    // Preserve only the activation we disarmed ourselves, never a later goal edit.
    const unchangedGoal = existing && ['waiting', 'creating', 'error'].includes(existing.phase) && latestGoal?.phase === 'active' &&
      latestGoal.id === existing.goal?.id && latestGoal.revision === existing.goal?.revision;
    const goal = unchangedGoal ? {...latestGoal, activation: existing.goal.activation} : latestGoal;
    const record = {...existing, version: 1, sessionId: agent.id,
      attempts: this.attempts(agent), successorId: existing?.successorId ?? `session-${randomUUID()}`,
      phase: phase ?? existing?.phase ?? 'prepared', prepared: true,
      rolloverRequested: this.rolloverRequests.has(agent.id) || existing?.rolloverRequested === true || ['waiting', 'creating'].includes(phase ?? existing?.phase),
      cwd: this.ctx.workingDirectory.get(agent.session), workspaceId: this.workspaceOf(agent.id)?.id ?? null,
      model: agent.model.current(), agentPreset: agent.session.header.agentPreset,
      goal, pending: [...(existing?.pending ?? [])],
      jobEvidence: jobResults.length ? jobResults : existing?.jobEvidence ?? [],
      handoffPath: this.path(agent.id, 'md')};
    const ids = new Set(record.pending.map(message => message.id));
    for (const message of pending) if (!ids.has(message.id)) { record.pending.push(message); ids.add(message.id); }
    // Pending inbox messages remain on the source until a successor is durable.
    const parent = [...this.records.values()].find(candidate => candidate.successorId === agent.id);
    let previousHandoff = '';
    if (parent) try { previousHandoff = await readFile(parent.handoffPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const handoff = buildHandoff({sourceId: agent.id, successorId: record.successorId, cwd: record.cwd,
      model: record.model, goal: record.goal, messages: [...agent.session.deriveMessages(),
        ...record.jobEvidence.map(job => ({role: 'tool', name: 'completed-source-job', content: {jobId: job.id, status: job.status, result: job.summary}}))],
      pending: record.pending, previousHandoff, attempts: record.attempts});
    record.prompt = handoff.prompt;
    await this.atomic(record.handoffPath, handoff.markdown);
    await this.save(record);
    if (!existing?.prepared) this.ctx.logger?.info?.(`session-relay 已保存首次交接记录，模型尝试次数=${record.attempts}`);
    return record;
  }
  observe(agent) {
    if (this.stopped || !this.enabled || !this.eligible(agent) || this.attempts(agent) < this.config.prepareAt || this.locks.has(agent.id)) return;
    this.lock(agent.id, async () => {
      if (this.records.get(agent.id)?.phase === 'sent') return;
      await this.checkpoint(agent);
    }).catch(error => this.report(agent.id, error));
  }
  async preStep(payload, next, forceRollover = false) {
    const {agent, messages = []} = payload;
    const record = this.records.get(agent.id);
    // A provider limit can fence a source before the local rollover threshold.
    // Keep that fence through pending phases and reloads until handoff commits.
    const pendingRollover = this.rolloverRequests.has(agent.id) || ['waiting', 'creating'].includes(record?.phase) ||
      (record?.phase === 'error' && record.rolloverRequested === true);
    if (record?.phase !== 'sent' && (!this.enabled || !this.eligible(agent) ||
      (!forceRollover && !pendingRollover && this.attempts(agent) < this.config.rolloverAt))) return next();
    this.rolloverRequests.add(agent.id);
    try {
      await this.lock(agent.id, async () => {
        // A concurrent idle migration may have committed while this claim waited.
        const current = this.records.get(agent.id);
        if (current?.phase === 'sent') return this.forward(agent, current, messages);
        const captured = await this.checkpoint(agent, messages, 'waiting');
        if (captured.goal?.phase === 'active' && captured.goal.activation === 'armed') this.ctx.get('goals')?.disarm(agent);
        // Keep input recoverable in the source log until the successor is durable.
        this.restoreClaims(agent, messages.filter(portable));
        await this.ctx.sessions.flush(agent.session);
      });
    } catch (error) {
      this.restoreClaims(agent, messages);
      await this.report(agent.id, error);
    }
    return {kind: 'reject'};
  }
  restoreClaims(agent, messages) {
    // Prepend in reverse so newer queued input never overtakes the claimed batch.
    for (const message of [...messages].reverse()) if (![...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(item => item.id === message.id)) {
      agent.inbox.prepend('next-turn', message);
    }
  }
  async report(id, error) {
    this.ctx.logger?.warn?.(`session-relay ${id}: ${error.message ?? String(error)}`);
    const expected = this.records.get(id);
    return this.lock(id, async () => {
      const record = this.records.get(id);
      // A newer checkpoint may already have recovered from this failure.
      if (!record || record !== expected) return;
      if (record.phase !== 'sent') record.phase = 'error';
      if (this.rolloverRequests.has(id)) record.rolloverRequested = true;
      record.error = error.message ?? String(error);
      try { await this.save(record); } catch (persistenceError) { this.ctx.logger?.warn?.(`session-relay could not save error: ${persistenceError.message}`); }
    });
  }
  async activities(agent) {
    const jobs = (this.ctx.get('jobs')?.list(agent.id) ?? []).filter(job => job.owner === agent.id);
    const activities = await this.ctx.waterfall('workspace/session-activity', {sessionId: agent.id}, () => Promise.resolve([]));
    return {jobs, busy: jobs.some(liveJob) || activities.some(activity => activity.kind === 'job' || activity.kind === 'subagent')};
  }
  tick() {
    if (this.stopped || !this.enabled) return;
    for (const record of this.records.values()) {
      if (this.locks.has(record.sessionId)) continue;
      if (record.phase === 'sent' && !record.activated) {
        this.lock(record.sessionId, () => this.activate(record)).catch(error => this.report(record.sessionId, error));
        continue;
      }
      if (!['waiting', 'creating'].includes(record.phase) && !(record.phase === 'sent' && record.error)) continue;
      const live = this.ctx.agents.get(record.sessionId);
      if (record.phase !== 'sent' && !(live ? this.eligible(live) : this.matches(record.model))) continue;
      if (live && live.status !== 'idle') continue;
      this.lock(record.sessionId, async () => {
        const resolved = live ? {agent: live} : await this.ctx.sessionController.resolveAgent(record.sessionId);
        if (resolved.error || !resolved.agent) throw new Error('Relay source could not be resumed');
        const agent = resolved.agent;
        if (agent.status !== 'idle') return;
        if (record.phase !== 'sent') return this.migrate(agent);
        const pending = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].filter(portable);
        await this.forward(agent, record, pending);
        for (const message of pending) agent.inbox.remove(message.id);
        await this.ctx.sessions.flush(agent.session);
        record.error = undefined;
        await this.save(record);
      }).catch(error => this.report(record.sessionId, error));
    }
  }
  async target(record) {
    let target = this.ctx.agents.get(record.successorId);
    if (!target) {
      const found = await this.ctx.sessionController.resolveAgent(record.successorId);
      if (found && !found.error) target = found.agent;
      const failure = found?.error;
      if (failure && failure.code !== 'session/not-found') throw failure;
    }
    // A committed successor may have been regrouped by the user since handoff.
    if (target && record.phase === 'sent') return target;
    const workspace = this.targetWorkspace(record);
    if (!target) {
      // workspaceId and cwd are mutually exclusive in SessionController.create.
      const location = workspace ? {workspaceId: workspace.id} : {cwd: record.cwd};
      const result = await this.ctx.agents.withoutInitiator(() => this.ctx.sessionController.create({...location,
        sessionId: record.successorId, ...(record.agentPreset ? {agentPreset: record.agentPreset} : {})}));
      if (result.sessionId !== record.successorId) throw new Error('Relay target was no longer blank; refusing a second successor');
      target = this.ctx.agents.get(result.sessionId);
      if (!target) throw new Error('Relay successor did not become live');
    }
    if (workspace && !this.workspaceOf(target.id) && !this.ctx.workspaceRegistry.archivedSessionIds?.includes(target.id)) {
      // Covers creation interrupted after the Session became durable but before
      // Workspace attachment; reuse the reserved identity, never create again.
      await workspace.attachSession(target.id);
    }
    return target;
  }
  async migrate(agent) {
    if (this.stopped || !this.enabled || !this.eligible(agent) || agent.status !== 'idle') return;
    const record = this.records.get(agent.id);
    if (!record || record.phase === 'sent') return;
    const {jobs, busy} = await this.activities(agent);
    if (busy || !this.eligible(agent)) return;
    // read() consumes terminal output. Cache each bounded, redacted result before
    // any later fallible operation, and never read that job again on retries.
    const jobResults = record.jobEvidence ??= [];
    const registry = this.ctx.get('jobs');
    for (const job of jobs) {
      if (liveJob(job) || jobResults.some(item => item.id === job.id)) continue;
      const summary = summarizeJobResult(registry.read(job.id, agent.id));
      jobResults.push({id: job.id, status: job.status, summary});
      await this.save(record);
    }
    const pending = [...agent.inbox.nextStep, ...agent.inbox.nextTurn];
    const current = await this.checkpoint(agent, pending, 'creating', jobResults);
    const successor = await this.target(current);
    const delivered = successor.session.deriveMessages().some(message => message.source?.kind === 'session-relay' && message.source?.fromSessionId === agent.id) ||
      [...successor.inbox.nextTurn, ...successor.inbox.nextStep].some(message => message.source?.kind === 'session-relay' && message.source?.fromSessionId === agent.id);
    if (!delivered) {
      if (this.ctx.workingDirectory.get(successor.session) !== current.cwd) await this.ctx.workingDirectory.set(successor, current.cwd);
      await successor.model.select(current.model);
      if (agent.options.maxTokens !== undefined) successor.options.maxTokens = agent.options.maxTokens;
      const permissions = this.ctx.get('permissionPresets');
      if (permissions) {
        const expected = permissions.permissionState(agent.session);
        const preset = permissions.current(agent.session);
        if (preset === 'custom') throw new Error('Custom permission settings require an explicit named preset before automatic relay');
        permissions.set(successor.session, preset);
        const actual = permissions.permissionState(successor.session);
        if (expected.sandbox !== actual.sandbox || expected.approval !== actual.approval) throw new Error('Successor permission settings do not match source');
      }
      const title = this.ctx.get('sessionTitle')?.get(agent.session)?.title;
      if (title) this.ctx.get('sessionTitle').rename(successor.session, `${title.replace(/ · 接力(?: \d+)?$/, '')} · 接力`);
      // Queue without waking, flush, then commit the source marker before any model request.
      successor.inject(this.message({content: [{type: 'text', text: current.prompt}], source: {kind: 'session-relay', part: 'checkpoint', fromSessionId: agent.id}}));
    }
    // Preserve pending human attachments and exact message identity. Summary text
    // is evidence; these original queued messages remain the authoritative input.
    for (const input of current.pending.filter(portable)) {
      if (!allMessages(successor).some(item => item.id === input.id)) successor.inject(input);
    }
    await this.ctx.sessions.flush(successor.session);
    current.phase = 'sent';
    current.error = undefined;
    await this.save(current);
    const pendingIds = new Set(current.pending.map(message => message.id));
    for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) if (pendingIds.has(message.id)) agent.inbox.remove(message.id);
    await this.ctx.sessions.flush(agent.session);
    await this.activate(current, successor);
    this.ctx.logger?.info?.(`session-relay 已完成会话交接，模型尝试次数=${current.attempts}，待转交消息数=${pendingIds.size}`);
  }
  async activate(record, target) {
    const successor = target ?? await this.target(record);
    const logged = successor.session.deriveMessages().some(message => message.source?.kind === 'session-relay' && message.source?.part === 'kickoff' && message.source?.fromSessionId === record.sessionId);
    if (!logged && successor.status === 'idle' && !this.awakened.has(successor.id)) {
      const goals = this.ctx.get('goals');
      const source = this.ctx.agents.get(record.sessionId);
      const latest = source && goals?.get(source);
      const goal = latest && (latest.id !== record.goal?.id || latest.revision !== record.goal?.revision || latest.phase !== 'active') ? latest : record.goal;
      const remaining = goal ? goal.maxGoalRounds - goal.roundsStarted : 0;
      record.kickoff ??= this.message({content: [{type: 'text', text: 'Continue the unfinished task from the persisted handoff above. Respect its completion and approval boundaries.'}], source: {kind: 'session-relay', part: 'kickoff', fromSessionId: record.sessionId}});
      await this.save(record);
      if (goal?.phase === 'active' && goal.activation === 'armed' && remaining > 0 && !goals?.get(successor)) {
        goals?.create(successor, {objective: goal.objective, maxGoalRounds: remaining});
      }
      // Cold resume does not wake an inbox by itself. Reuse its canonical id,
      // removing the old queued copy first, so a crash never duplicates input.
      if (allMessages(successor).some(item => item.id === record.kickoff.id)) successor.inbox.remove(record.kickoff.id);
      successor.followup(record.kickoff);
      this.awakened.add(successor.id);
      await this.ctx.sessions.flush(successor.session);
    }
    record.activated = true;
    await this.save(record);
  }
  async forward(agent, record, messages) {
    const meaningful = messages.filter(portable);
    if (!meaningful.length) return;
    const successor = await this.target(record);
    for (const message of meaningful) {
      if (message.content?.length && !allMessages(successor).some(item => item.id === message.id)) successor.followup(message);
    }
    await this.ctx.sessions.flush(successor.session);
  }
  status() {
    const records = new Map(this.records);
    const availableModels = new Set();
    for (const [id, record] of records) if (record.phase !== 'sent' && !this.matches(record.model)) records.delete(id);
    for (const agent of this.ctx.agents.list()) {
      if (agent.session.header.origin === 'subagent') continue;
      const selection = agent.model.current();
      if (this.acceptsProvider(selection) && selection.model) availableModels.add(selection.model);
      if (!this.matches(selection)) {
        if (records.get(agent.id)?.phase !== 'sent') records.delete(agent.id);
        continue;
      }
      const old = records.get(agent.id);
      records.set(agent.id, {...old, sessionId: agent.id, attempts: this.attempts(agent), phase: old?.phase ?? 'watching', prepared: old?.prepared ?? false});
    }
    const catalog = this.catalog();
    return {...this.modelList(), availableModels: [...availableModels], catalog: catalog.models, catalogProviders: catalog.providers,
      catalogReady: Boolean(this.catalogState), catalogError: catalog.error,
      enabled: this.enabled, prepareAt: this.config.prepareAt, rolloverAt: this.config.rolloverAt, hardLimit: this.config.hardLimit,
      records: [...records.values()].map(({sessionId, attempts, phase, successorId, handoffPath, error, prepared, updatedAt}) => ({sessionId, attempts, phase, successorId, handoffPath, error, prepared, updatedAt}))};
  }
  async control(action, sessionId) {
    if (action === 'enable' || action === 'disable') {
      await this.updateSettings(action);
    } else if (action === 'retry') {
      const record = this.records.get(safeId(sessionId));
      if (!record || record.phase === 'sent') throw new Error('No retryable relay for this session');
      record.phase = 'waiting'; record.error = undefined;
      record.rolloverRequested = true;
      this.rolloverRequests.add(record.sessionId);
      await this.save(record);
    } else throw new Error('Unknown relay action');
    this.tick();
    return this.status();
  }
  async dispose() {
    this.stopped = true;
    await Promise.allSettled([...this.operations]);
  }
}
