import test from 'node:test';
import assert from 'node:assert/strict';
import {registerRelayRoutes} from '../lib/http.js';

function fixture(t, overrides = {}) {
  const routes = new Map(), calls = [], warnings = [], cleanups = [];
  const state = {enabled: true, records: []};
  const relay = {status: () => state, control: async (...args) => { calls.push(args); return state; }, ...overrides};
  const ctx = {
    connection: {fetch: {register(route) {
      assert.equal(routes.has(route.path), false);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    }}},
    effect(start) { cleanups.push(start()); },
    logger: {warn: warning => warnings.push(warning)},
  };
  registerRelayRoutes(ctx, relay);
  const dispose = () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); };
  t.after(dispose);
  return {ctx, routes, calls, warnings, state, dispose,
    status: () => routes.get('/api/session-relay/status').fetch(new Request('http://dsh.internal/api/session-relay/status')),
    control(body, contentType = 'application/json') {
      return routes.get('/api/session-relay/control').fetch(new Request('http://dsh.internal/api/session-relay/control', {
        method: 'POST', headers: {'Content-Type': contentType}, body,
      }));
    },
  };
}

test('carrier-neutral exact routes return noncached JSON and unregister on disposal', async t => {
  const f = fixture(t);
  assert.deepEqual(f.routes.get('/api/session-relay/status').methods, ['GET']);
  assert.deepEqual(f.routes.get('/api/session-relay/control').methods, ['POST']);
  assert.equal(f.routes.get('/api/session-relay/control').requestBody, 'streaming');
  const response = await f.status();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), f.state);
  f.dispose();
  assert.equal(f.routes.size, 0);
});

test('control routes preserve the action and session ID for the relay service', async t => {
  const f = fixture(t);
  for (const action of ['enable', 'disable', 'retry']) {
    const response = await f.control(JSON.stringify({action, sessionId: 'session-source'}), 'Application/JSON; charset=utf-8');
    assert.equal(response.status, 200);
  }
  assert.deepEqual(f.calls, ['enable', 'disable', 'retry'].map(action => [action, 'session-source']));
});

for (const [body, contentType, expected] of [
  ['{}', 'text/plain', 415],
  ['', 'application/json', 400],
  ['{', 'application/json', 400],
  ['[]', 'application/json', 400],
  ['null', 'application/json', 400],
  ['{"action":"erase"}', 'application/json', 400],
  ['{"action":"retry","sessionId":123}', 'application/json', 400],
  [' '.repeat(4097), 'application/json', 413],
  [new Uint8Array([0xff, 0xfe]), 'application/json', 400],
]) {
  test(`reject invalid control body (${contentType}, ${typeof body === 'string' ? body.slice(0, 30) : 'invalid UTF8'}) with ${expected}`, async t => {
    const f = fixture(t);
    const response = await f.control(body, contentType);
    assert.equal(response.status, expected);
    assert.equal(f.calls.length, 0);
  });
}

test('streamed multibyte UTF8 commands are bounded by bytes and reassembled before parsing', async t => {
  const f = fixture(t);
  const bytes = new TextEncoder().encode(JSON.stringify({action: 'retry', sessionId: 'session-中文'}));
  const stream = new ReadableStream({start(controller) {
    for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
    controller.close();
  }});
  const response = await f.routes.get('/api/session-relay/control').fetch(new Request('http://dsh.internal/api/session-relay/control', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: stream, duplex: 'half',
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(f.calls, [['retry', 'session-中文']]);
});

test('expected control failures return 400 and internal status failures return a generic 500', async t => {
  const f = fixture(t, {control() { throw new Error('No retry target'); }, status() { throw new Error('private diagnostic'); }});
  const control = await f.control('{"action":"retry"}');
  assert.equal(control.status, 400);
  assert.deepEqual(await control.json(), {error: 'No retry target'});
  const status = await f.status();
  assert.equal(status.status, 500);
  assert.doesNotMatch(await status.text(), /private diagnostic/);
  assert.match(f.warnings[0], /private diagnostic/);
});

