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
 * @param {{succeeded: boolean, summary: string}} outcome
 */
export function modelAnswer(outcome) {
  return {
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify(outcome) }],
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
