import { Remote, RemoteError, TypertRemoteService, principalOf } from '@deepseek-ai/dsh-typert-protocol';

function markRemote(service, name) {
  Remote(Object.getPrototypeOf(service)[name], {
    kind: 'method', name, static: false, private: false,
    addInitializer(initialize) { initialize.call(service); },
  });
}

function assertOwner(ctx) {
  const invocation = ctx.invocation;
  // This adapter is Remote-only: missing invocation must also fail closed.
  if (!invocation || principalOf(invocation) !== undefined) {
    throw new RemoteError('session-relay/forbidden', 'Session relay requires an owner Peer', {});
  }
}

export class SessionRelayRemote extends TypertRemoteService {
  constructor(ctx, relay) {
    super(ctx, 'sessionRelayRemote');
    this.relay = relay;
    markRemote(this, 'status');
    markRemote(this, 'control');
  }

  status(signal) {
    assertOwner(this.ctx);
    signal.throwIfAborted();
    return this.relay.status();
  }

  control(command, signal) {
    assertOwner(this.ctx);
    signal.throwIfAborted();
    if (command?.action === 'setModels') {
      if (Array.isArray(command) || !Array.isArray(command.models) || command.models.some(model => typeof model !== 'string') ||
          Object.keys(command).some(key => !['action', 'models'].includes(key))) {
        throw new RemoteError('session-relay/invalid-command', 'Invalid model selection', {});
      }
      return this.relay.updateSettings('setModels', command.models).then(() => this.relay.status(), error => {
        throw new RemoteError('session-relay/model-update', error.message, {});
      });
    }
    if (command?.action === 'addModel' || command?.action === 'removeModel') {
      if (Array.isArray(command) || typeof command.model !== 'string' || Object.keys(command).some(key => !['action', 'model'].includes(key))) {
        throw new RemoteError('session-relay/invalid-command', 'Invalid model command', {});
      }
      return this.relay.updateSettings(command.action, command.model).then(() => this.relay.status(), error => {
        throw new RemoteError('session-relay/model-update', error.message, {});
      });
    }
    if (!command || typeof command !== 'object' || Array.isArray(command) ||
        Object.keys(command).some(key => key !== 'action' && key !== 'sessionId') ||
        !['enable', 'disable', 'retry'].includes(command.action) ||
        (command.sessionId !== undefined && typeof command.sessionId !== 'string') ||
        (command.action === 'retry' && !command.sessionId)) {
      throw new RemoteError('session-relay/invalid-command', 'Invalid relay command', {});
    }
    return this.relay.control(command.action, command.sessionId);
  }
}
