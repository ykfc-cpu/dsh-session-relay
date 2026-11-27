// Register through Connection so both the Web bridge and desktop-owned carrier
// dispatch these routes with the same authenticated owner Peer.
const BODY_LIMIT = 4096;
const json = (status, value) => new Response(JSON.stringify(value), {
  status,
  headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
});

async function commandBody(request) {
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return {response: json(415, {error: 'Expected application/json'})};
  }
  const reader = request.body?.getReader();
  const chunks = [];
  let length = 0;
  if (reader) {
    try {
      for (;;) {
        request.signal.throwIfAborted();
        const {done, value} = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > BODY_LIMIT) {
          await reader.cancel();
          return {response: json(413, {error: 'Body too large'})};
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let command;
  try { command = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
  catch { return {response: json(400, {error: 'Invalid JSON'})}; }
  if (!command || typeof command !== 'object' || Array.isArray(command)) {
    return {response: json(400, {error: 'Invalid command'})};
  }
  if (!['enable', 'disable', 'retry'].includes(command.action) ||
      (command.sessionId !== undefined && typeof command.sessionId !== 'string')) {
    return {response: json(400, {error: 'Invalid command'})};
  }
  return {command};
}

export function registerRelayRoutes(ctx, relay) {
  const guarded = handler => async request => {
    try { return await handler(request); }
    catch (error) {
      ctx.logger?.warn?.(`session-relay HTTP: ${error.message ?? String(error)}`);
      return json(500, {error: 'Relay service failed; inspect host logs'});
    }
  };
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/session-relay/status', methods: ['GET'], requestBody: 'buffered',
    fetch: guarded(() => json(200, relay.status())),
  }), 'session-relay: status route for all carriers');
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/session-relay/control', methods: ['POST'], requestBody: 'streaming',
    fetch: guarded(async request => {
      const parsed = await commandBody(request);
      if (parsed.response) return parsed.response;
      try { return json(200, await relay.control(parsed.command.action, parsed.command.sessionId)); }
      catch (error) { return json(400, {error: error.message ?? String(error)}); }
    }),
  }), 'session-relay: control route for all carriers');
}
