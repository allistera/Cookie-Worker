import { vi } from 'vitest';

/**
 * A postgres.js-shaped tagged-template mock. Each call to the returned `sql`
 * consumes the next queued result (FIFO) — tests queue results in the order
 * the handler under test is expected to issue queries. `sql.begin(callback)`
 * runs the callback with the same mock, so a transaction's queries draw from
 * the same queue as everything around it. `sql.json(value)` hands the value
 * back, so a test reads the object the query was given.
 *
 * @param {unknown[][]} results
 * @returns {any} Shaped like postgres.js's Sql, loosely typed so tests can
 *   pass it wherever the real thing is expected.
 */
export function createMockSql(results = []) {
  const queue = [...results];
  /** @type {{text: string, values: unknown[]}[]} */
  const calls = [];

  /** @type {any} */
  const sql = vi.fn((strings, ...values) => {
    calls.push({ text: strings.join('?'), values });
    return Promise.resolve(queue.length ? queue.shift() : []);
  });
  sql.begin = vi.fn(async (/** @type {(sql: any) => unknown} */ callback) => callback(sql));
  sql.json = (/** @type {unknown} */ value) => value;
  sql.end = vi.fn(async () => undefined);
  sql.calls = calls;
  return sql;
}

/**
 * A stand-in for cookie-web-tasks' Internal entrypoint that answers every
 * call with `respond(call)` and remembers what it was asked.
 *
 * @param {(call: {method: string, path: string, body?: any}) => {status: number, body?: unknown}} [respond]
 */
export function createTasksService(respond = () => ({ status: 200, body: {} })) {
  /** @type {{identity: any, call: {method: string, path: string, body?: any}}[]} */
  const calls = [];
  return {
    calls,
    call: vi.fn(async (identity, call) => {
      calls.push({ identity, call });
      return { body: null, ...respond(call) };
    }),
  };
}

/**
 * A final answer from an automation's model, as the Responses API sends it.
 *
 * @param {{succeeded: boolean, summary: string, output?: string}} outcome
 */
export function modelAnswer(outcome) {
  return {
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify({ output: '', ...outcome }) }],
      },
    ],
  };
}

/**
 * One tool call from an automation's model, as the Responses API sends it.
 *
 * @param {string} callId @param {string} name @param {unknown} [args]
 */
export function modelToolCall(callId, name, args = {}) {
  return {
    type: 'function_call',
    id: `fc_${callId}`,
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
  };
}

/**
 * A stand-in for the Responses API, passed as `fetchImpl`: it answers each
 * request with the next payload (a model that says it is done once they run
 * out) and keeps each request with its body parsed as it was sent.
 *
 * @param {unknown[]} [payloads]
 */
export function createResponsesApi(payloads = []) {
  const queue = [...payloads];
  /** @type {{method: string, headers: Record<string, string>, body: any}[]} */
  const requests = [];
  const fetchImpl = vi.fn(async (/** @type {unknown} */ _url, /** @type {any} */ init) => {
    requests.push({ method: init.method, headers: init.headers, body: JSON.parse(init.body) });
    return Response.json(
      queue.length ? queue.shift() : modelAnswer({ succeeded: true, summary: 'Done.' }),
    );
  });
  return {
    fetchImpl: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchImpl)),
    mock: fetchImpl,
    requests,
  };
}

/**
 * A stand-in for shared/safe-https.js's requestPublicHttps: `respond` answers
 * each request with { status?, headers?, json? | text? }, and every request
 * is kept with its body parsed (JSON, or a form's fields).
 *
 * @param {(request: {url: string, method: string, headers: Record<string, string>, body: any}) =>
 *   {status?: number, headers?: Record<string, string | undefined>, json?: unknown, text?: string} | undefined} respond
 */
export function createPublicRequest(respond) {
  /** @type {{url: string, method: string, headers: Record<string, string>, body: any}[]} */
  const requests = [];
  const request = vi.fn(
    async (/** @type {string | URL} */ url, /** @type {any} */ options = {}) => {
      const headers = options.headers ?? {};
      const raw = options.body ?? null;
      let body = raw;
      if (raw && headers['Content-Type'] === 'application/json') body = JSON.parse(raw);
      else if (raw) body = Object.fromEntries(new URLSearchParams(raw));
      const seen = { url: String(url), method: options.method ?? 'GET', headers, body };
      requests.push(seen);
      const answer = respond(seen) ?? { status: 404, json: {} };
      const text = answer.text ?? JSON.stringify(answer.json ?? null);
      return {
        status: answer.status ?? 200,
        headers: new Headers({
          'content-type': answer.text === undefined ? 'application/json' : 'text/event-stream',
          ...answer.headers,
        }),
        url: String(url),
        body: new TextEncoder().encode(text),
        truncated: false,
      };
    },
  );
  return {
    request: /** @type {import('../src/mcpClient.js').PublicRequest} */ (
      /** @type {unknown} */ (request)
    ),
    requests,
  };
}

export const MCP_URL = 'https://ai.todoist.net/mcp';
const RESOURCE_METADATA = 'https://ai.todoist.net/.well-known/oauth-protected-resource/mcp';
export const OAUTH_ENDPOINTS = {
  authorization_endpoint: 'https://todoist.com/oauth/authorize',
  token_endpoint: 'https://todoist.com/oauth/access_token',
  registration_endpoint: 'https://todoist.com/oauth/register',
  code_challenge_methods_supported: ['S256'],
};

/**
 * An MCP server that wants an OAuth sign-in, with its authorization server:
 * it lists `tools` to a request carrying `token` (or any request when `token`
 * is `null`) and turns the rest away.
 *
 * @param {{
 *   url?: string,
 *   token?: string | null,
 *   tools?: unknown[],
 *   metadata?: Record<string, unknown> | null,
 *   tokens?: () => {status?: number, json?: unknown},
 *   call?: (params: {name: string, arguments: any}) => unknown,
 * }} [options]
 */
export function createMcpServer(options = {}) {
  const {
    url: serverUrl = MCP_URL,
    token = 'access-1',
    tools = [
      { name: 'find-tasks', description: 'Finds tasks.', annotations: { readOnlyHint: true } },
    ],
    metadata = OAUTH_ENDPOINTS,
    tokens = () => ({
      json: { access_token: token, refresh_token: 'refresh-1', expires_in: 3600 },
    }),
    call = ({ name }) => ({ content: [{ type: 'text', text: `${name} ran` }] }),
  } = options;
  return createPublicRequest(({ url, headers, body }) => {
    if (url === serverUrl) {
      if (token !== null && headers.Authorization !== `Bearer ${token}`) {
        return {
          status: 401,
          headers: {
            'www-authenticate': `Bearer resource_metadata="${RESOURCE_METADATA}", scope="data:read_write"`,
          },
          json: { error: 'Unauthorized' },
        };
      }
      if (body.method === 'initialize') {
        return {
          headers: { 'mcp-session-id': 'session-1' },
          json: { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
        };
      }
      if (body.method === 'tools/call') {
        return {
          json: {
            jsonrpc: '2.0',
            id: body.id,
            result: call(body.params),
          },
        };
      }
      if (body.method === 'tools/list') {
        // An event stream, as a streamable HTTP server may answer.
        return {
          text: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools } })}\n\n`,
        };
      }
      return { status: 202, json: null };
    }
    if (url === RESOURCE_METADATA) {
      return { json: { authorization_servers: ['https://todoist.com'] } };
    }
    if (url === 'https://todoist.com/.well-known/oauth-authorization-server') {
      return metadata ? { json: metadata } : { status: 404, json: {} };
    }
    if (url === OAUTH_ENDPOINTS.registration_endpoint) {
      return { status: 201, json: { client_id: 'client-1' } };
    }
    if (url === OAUTH_ENDPOINTS.token_endpoint) return tokens();
    return undefined;
  });
}
