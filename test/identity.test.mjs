import test from 'node:test';
import assert from 'node:assert/strict';
import { applySessionIdentity } from '../lib/identity.js';

const BASE_URL = 'http://127.0.0.1:8787/bili/http://127.0.0.1:3425/v1';
const REQUIRED = ['session_id', 'x-session-id', 'x-client-request-id'];
const OPTIONAL = [
  'x-magpie-session', 'x-opencode-session', 'x-session-affinity', 'session-id',
  'x-claude-code-session-id', 'x-conversation-id', 'x-deepseek-harness-session-id',
];
const request = overrides => ({
  provider: 'magpie-responses', model: 'xingchi/gpt-6.1-sol',
  baseURL: BASE_URL, sessionId: 'session_successor-2', ...overrides,
});
const snapshot = headers => [...headers.entries()];
function unchanged(input, config) {
  const headers = new Headers({ session_id: 'fixed-session', authorization: 'Bearer fixture-only', 'x-custom': 'retained' });
  const before = snapshot(headers);
  assert.equal(applySessionIdentity(input, headers, config), headers);
  assert.deepEqual(snapshot(headers), before);
}

test('returns the same Headers and overrides fixed native identity for the scoped request', () => {
  const input = Object.freeze(request());
  const headers = new Headers(Object.fromEntries(REQUIRED.map(name => [name, 'old-fixed-id'])));
  assert.equal(applySessionIdentity(input, headers), headers);
  for (const name of REQUIRED) assert.equal(headers.get(name), input.sessionId);
});

test('does not invent absent higher-priority identity headers', () => {
  const headers = new Headers();
  applySessionIdentity(request(), headers);
  assert.deepEqual([...headers.keys()].sort(), [...REQUIRED].sort());
  for (const name of OPTIONAL) assert.equal(headers.has(name), false);
});

test('overwrites every present higher-priority alias case-insensitively', () => {
  const headers = new Headers(Object.fromEntries(
    [...REQUIRED, ...OPTIONAL].map(name => [name.toUpperCase(), 'old-static-identity']),
  ));
  const input = request({ sessionId: 'Next_DSH-Session' });
  applySessionIdentity(input, headers);
  for (const name of [...REQUIRED, ...OPTIONAL]) {
    assert.equal(headers.get(name), input.sessionId);
    assert.equal(headers.get(name.toUpperCase()), input.sessionId);
  }
  assert.equal([...headers.keys()].length, REQUIRED.length + OPTIONAL.length);
});

test('preserves authorization, cookies, credentials and unrelated request metadata', () => {
  const retained = {
    Authorization: 'Bearer test-fixture-not-a-real-token',
    Cookie: 'fixture=test-value',
    'X-Api-Key': 'test-fixture-key',
    'Proxy-Authorization': 'Basic fixture-only',
    'Content-Type': 'application/json',
    'X-Custom-Trace': 'trace-unmodified',
  };
  const headers = new Headers({ ...retained, 'Session-ID': 'old-session' });
  const body = Object.freeze({ prompt_cache_key: 'body-key-untouched', input: Object.freeze([]) });
  const input = Object.freeze(request({ body }));
  const before = JSON.stringify(input);
  applySessionIdentity(input, headers);
  for (const [name, value] of Object.entries(retained)) assert.equal(headers.get(name), value);
  assert.equal(input.body, body);
  assert.equal(JSON.stringify(input), before);
});

test('unrelated providers, models, auxiliary purposes and base URLs are exact no-ops', () => {
  for (const overrides of [
    { provider: 'other' }, { provider: 'MAGPIE-RESPONSES' },
    { model: 'xingchi/gpt-6.1' }, { model: 'XINGCHI/gpt-6.1-sol' },
    { purpose: 'session-title' }, { purpose: 'compaction' },
    { purpose: 'conversation' }, { purpose: 'main' }, { purpose: '' }, { purpose: null },
    { baseURL: BASE_URL + '/' }, { baseURL: BASE_URL + '?route=1' },
    { baseURL: 'http://localhost:8787/bili/http://127.0.0.1:3425/v1' },
    { baseURL: 'http://127.0.0.1:3425/v1' }, { baseURL: undefined },
  ]) unchanged(request(overrides));
  unchanged(undefined);
  unchanged(null);
  unchanged({});
});

test('explicitly undefined purpose is ordinary conversation and remains eligible', () => {
  const headers = new Headers();
  applySessionIdentity(request({ purpose: undefined }), headers);
  assert.equal(headers.get('session_id'), 'session_successor-2');
});

test('invalid session IDs are no-ops, including whitespace and final newlines', () => {
  for (const sessionId of [
    undefined, null, 123, {}, [], '', 'x'.repeat(181),
    'has space', 'slash/id', 'dot.id', 'colon:id', 'plus+id',
    '会话', 'abc\u200b', ' padded', 'padded ', 'abc\n', 'abc\r',
    'abc\r\n', '\nabc', 'abc\ndef', 'abc\0def',
  ]) unchanged(request({ sessionId }));
});

test('valid session IDs include both length boundaries and ASCII mixed separators', () => {
  for (const sessionId of ['a', '_', '-', 'Az_09-next', 'Z'.repeat(180)]) {
    const headers = new Headers();
    applySessionIdentity(request({ sessionId }), headers);
    for (const name of REQUIRED) assert.equal(headers.get(name), sessionId);
  }
});

test('identityHeaders false disables mutation while omitted or other values remain enabled', () => {
  unchanged(request(), { identityHeaders: false });
  for (const identityHeaders of [undefined, true, 0, '', null]) {
    const headers = new Headers();
    applySessionIdentity(request(), headers, { identityHeaders });
    assert.equal(headers.get('session_id'), 'session_successor-2');
  }
});

test('identityBaseURL override is exact, does not broaden provider/model/purpose scope', () => {
  const alternate = 'http://127.0.0.1:9001/v1';
  const config = Object.freeze({ identityBaseURL: alternate });
  unchanged(request(), config);
  unchanged(request({ baseURL: alternate + '/' }), config);
  unchanged(request({ baseURL: alternate, provider: 'other' }), config);
  unchanged(request({ baseURL: alternate, model: 'other' }), config);
  unchanged(request({ baseURL: alternate, purpose: 'session-title' }), config);
  const headers = new Headers();
  applySessionIdentity(request({ baseURL: alternate }), headers, config);
  assert.equal(headers.get('session_id'), 'session_successor-2');
});

test('concurrent calls isolate request-owned Headers and leave configuration untouched', async () => {
  const config = Object.freeze({ identityHeaders: true, identityBaseURL: BASE_URL });
  const calls = ['first_session', 'second_session'].map(sessionId => ({
    input: Object.freeze(request({ sessionId })),
    headers: new Headers({ 'X-Session-Affinity': 'static-affinity', Authorization: 'Bearer fixture-only' }),
  }));
  const outputs = await Promise.all(calls.map(({ input, headers }) => Promise.resolve().then(() =>
    applySessionIdentity(input, headers, config))));
  for (let i = 0; i < calls.length; i++) {
    const { input, headers } = calls[i];
    assert.equal(outputs[i], headers);
    for (const name of [...REQUIRED, 'x-session-affinity']) assert.equal(headers.get(name), input.sessionId);
    assert.equal(headers.get('authorization'), 'Bearer fixture-only');
    assert.equal(headers.has('x-magpie-session'), false);
  }
  assert.notEqual(outputs[0], outputs[1]);
  assert.deepEqual(config, { identityHeaders: true, identityBaseURL: BASE_URL });
});
