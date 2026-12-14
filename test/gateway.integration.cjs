// 使用桌面运行时的 --expose-internals 参数，按本地链接包规则解析依赖。
// This exercises real installed services in memory, not desktop authentication.
const assert = require('node:assert/strict');
const {createRequire} = require('node:module');
const {resolve} = require('node:path');
const runtimePackage = process.env.DSH_RUNTIME_PACKAGE || resolve(process.execPath, '..', 'resources/app.asar/dsh/package.json');
const runtime = createRequire(runtimePackage);
const {createRuntimeResolution, PluginPackages} = runtime('@deepseek-ai/dsh-app-boot');
const {Context} = runtime('@deepseek-ai/cordis');
const {Peer, HostConnectionService} = runtime('@deepseek-ai/dsh-client-connection');

(async () => {
  const ctx = new Context();
  const peers = [];
  try {
    const root = resolve(process.env.DSH_PLUGIN_PACKAGE_ROOT || resolve(__dirname, '..'));
    const resolution = await createRuntimeResolution({installAnchor: runtimePackage});
    new PluginPackages(ctx, {resolution: {...resolution, linkedRoots: [{name: require(resolve(root, 'package.json')).name, realPath: root}]}});
    const plugin = createRequire(resolve(root, 'lib/remote.js'));
    for (const dependency of ['@deepseek-ai/dsh-typert-protocol', '@deepseek-ai/dsh-llm/message']) {
      assert.equal(plugin.resolve(dependency), runtime.resolve(dependency));
    }
    plugin('./index.js');
    const {SessionRelayRemote} = plugin('./remote.js');
    new HostConnectionService(ctx, [], {});
    for (const name of ['typert-registry', 'api-remote-access', 'api-gateway']) {
      const Service = runtime('@deepseek-ai/dsh-' + name).default;
      new Service(ctx, Service.Config?.());
    }
    const calls = [];
    const fiber = ctx.plugin({name: 'relay-gateway-integration', apply(scope) {
      new SessionRelayRemote(scope, {
        status: () => ({enabled: true, records: []}),
        control: async (...args) => {calls.push(args); return {enabled: false, records: []};},
      });
    }});
    await fiber.await();
    const owner = new Peer(ctx, {principal: {kind: 'owner'}});
    const outsider = new Peer(ctx, {principal: {kind: 'test-nonowner'}});
    peers.push(owner, outsider);
    const signal = new AbortController().signal;
    const invoke = (method, args, peer = owner, callSignal = signal) => ctx.typertGateway.dispatchRpc(
      'sessionRelayRemote/' + method, {args}, callSignal, peer);
    assert.deepEqual(await invoke('status', {}), {ok: true, value: {enabled: true, records: []}});
    assert.deepEqual(await invoke('control', {command: {action: 'disable'}}), {ok: true, value: {enabled: false, records: []}});
    assert.deepEqual(calls, [['disable', undefined]]);
    assert.equal((await invoke('status', {surplus: true})).error.code, 'gateway/arguments-invalid');
    for (const args of [{}, {command: null}, {command: {action: 'wat'}}, {command: {action: 'retry'}}]) {
      assert.equal((await invoke('control', args)).error.code, 'session-relay/invalid-command');
    }
    // Deliberately permit policy to prove the adapter enforces its own owner fence.
    ctx.remoteAccess.decide = () => ({kind: 'allow'});
    assert.equal((await invoke('status', {}, outsider)).error.code, 'session-relay/forbidden');
    assert.equal((await invoke('control', {command: {action: 'enable'}}, outsider)).error.code, 'session-relay/forbidden');
    assert.equal((await invoke('status', {}, owner, AbortSignal.abort())).error.code, 'gateway/cancelled');
    const handler = ctx.connection.createSharedFetchHandler('/api');
    const response = await handler.fetch(new Request('http://test/api/sessionRelayRemote/status', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({type: 'client-request', rpcId: 'relay-test', method: 'sessionRelayRemote/status', payload: {args: {}}}),
    }), owner);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      type: 'server-response', rpcId: 'relay-test', result: {ok: true, value: {enabled: true, records: []}},
    });
    await fiber.dispose();
    assert.equal((await invoke('status', {})).error.code, 'gateway/invocation-unavailable');
    console.log('PASS real installed Gateway/Connection: discovery, named args, owner fence, cancellation, carrier envelope, disposal');
  } finally {
    await Promise.all(peers.map(peer => peer.dispose()));
    await ctx.fiber.dispose();
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
