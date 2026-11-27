const DEFAULT_BASE_URL = 'http://127.0.0.1:8787/bili/http://127.0.0.1:3425/v1';
const SESSION_ID = /^[a-zA-Z0-9_-]{1,180}$/;
const OPTIONAL_IDENTITY_HEADERS = [
  'x-magpie-session',
  'x-opencode-session',
  'x-session-affinity',
  'session-id',
  'x-claude-code-session-id',
  'x-conversation-id',
  'x-deepseek-harness-session-id',
];

/** Normalize only transport identity for the explicitly configured model route. */
export function applySessionIdentity(request, headers, config = {}) {
  const sessionId = request?.sessionId;
  if (config.identityHeaders === false
    || request?.provider !== 'magpie-responses'
    || request.model !== 'xingchi/gpt-6.1-sol'
    || request.purpose !== undefined
    || request.baseURL !== (config.identityBaseURL ?? DEFAULT_BASE_URL)
    || typeof sessionId !== 'string'
    // Comparing the whole match also rejects a final newline accepted by `$`.
    || SESSION_ID.exec(sessionId)?.[0] !== sessionId) return headers;

  headers.set('session_id', sessionId);
  headers.set('x-session-id', sessionId);
  headers.set('x-client-request-id', sessionId);
  for (const name of OPTIONAL_IDENTITY_HEADERS) {
    if (headers.has(name)) headers.set(name, sessionId);
  }
  return headers;
}
