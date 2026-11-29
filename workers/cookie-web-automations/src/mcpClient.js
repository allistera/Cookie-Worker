// The little of an MCP client Cookie needs: start a session with a server
// over streamable HTTP, list the tools it offers and call one.
//
// Every request goes through shared/safe-https.js, which refuses anything
// but public https hosts, never follows a redirect (one could carry the
// token elsewhere) and caps what is read.

import { requestPublicHttps } from '../../../shared/safe-https.js';

const PROTOCOL_VERSION = '2025-06-18';
const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_TOOLS = 200;
const MAX_PAGES = 10;
const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 600;

/** @typedef {typeof requestPublicHttps} PublicRequest */
/** @typedef {{name: string, title: string, description: string, readOnly: boolean}} McpTool */

/** A server that could not be used; `status` is its HTTP answer, 0 for none. */
export class McpError extends Error {
  /** @param {string} message @param {number} [status] */
  constructor(message, status = 0) {
    super(message);
    this.name = 'McpError';
    this.status = status;
  }
}

/**
 * The JSON a response carries, or null: a server answers a request with JSON
 * or with an event stream whose `data:` lines are JSON-RPC messages.
 *
 * @param {{headers: Headers, body: Uint8Array | null}} response
 * @param {number} [id] The JSON-RPC id whose answer is wanted from a stream.
 * @returns {any}
 */
export function responseJson(response, id) {
  const text = response.body ? new TextDecoder().decode(response.body) : '';
  const parse = (/** @type {string} */ value) => {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  };
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    return parse(text);
  }
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    const message = data ? parse(data) : null;
    if (message && (id === undefined || message.id === id)) return message;
  }
  return null;
}

/**
 * One JSON-RPC message to the server.
 *
 * @param {string} url
 * @param {Record<string, unknown>} message
 * @param {{token?: string | null, session?: string | null, version?: string, request?: PublicRequest}} options
 */
export function postMessage(url, message, options = {}) {
  const { token, session, version, request = requestPublicHttps } = options;
  return request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(session ? { 'Mcp-Session-Id': session } : {}),
      ...(version ? { 'MCP-Protocol-Version': version } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    timeoutMs: TIMEOUT_MS,
    maxResponseBytes: MAX_RESPONSE_BYTES,
  });
}

/** The first message of a session, also what an unauthenticated probe sends. */
export const INITIALIZE = {
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'Cookie', version: '1' },
  },
};

/** @param {unknown} value @param {number} max */
function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * A session with a server: `tools()` lists what it offers as the server
 * describes it, and `call()` runs one tool and answers with its text.
 *
 * @typedef {{
 *   tools(): Promise<any[]>,
 *   call(name: string, args: unknown): Promise<{text: string, isError: boolean}>,
 * }} McpSession
 */

/**
 * Starts a session. Throws McpError, carrying the server's status, when the
 * server turns the session away.
 *
 * @param {string} url
 * @param {{token?: string | null, request?: PublicRequest}} [options]
 * @returns {Promise<McpSession>}
 */
export async function openSession(url, options = {}) {
  const { token = null, request } = options;
  const started = await postMessage(url, INITIALIZE, { token, request });
  if (started.status < 200 || started.status >= 300) {
    throw new McpError('The server refused to start a session', started.status);
  }
  const hello = responseJson(started, INITIALIZE.id);
  if (!hello?.result) throw new McpError('The server did not start a session');
  const session = started.headers.get('mcp-session-id');
  const version = text(hello.result.protocolVersion, 40) || PROTOCOL_VERSION;
  const common = { token, session, version, request };
  await postMessage(url, { method: 'notifications/initialized' }, common);
  let nextId = INITIALIZE.id;

  /** @param {string} method @param {Record<string, unknown>} params @param {string} doing */
  const ask = async (method, params, doing) => {
    nextId += 1;
    const id = nextId;
    const response = await postMessage(url, { id, method, params }, common);
    if (response.status < 200 || response.status >= 300) {
      throw new McpError(`The server refused to ${doing}`, response.status);
    }
    const message = responseJson(response, id);
    if (!message?.result) {
      throw new McpError(text(message?.error?.message, 300) || `The server did not ${doing}`);
    }
    return message.result;
  };

  return {
    async tools() {
      /** @type {any[]} */
      const tools = [];
      let cursor;
      for (let page = 0; page < MAX_PAGES && tools.length < MAX_TOOLS; page += 1) {
        const result = await ask('tools/list', cursor ? { cursor } : {}, 'list its tools');
        if (!Array.isArray(result.tools)) throw new McpError('The server did not list its tools');
        tools.push(...result.tools.filter((/** @type {any} */ tool) => text(tool?.name, 200)));
        cursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
        if (!cursor) break;
      }
      return tools.slice(0, MAX_TOOLS);
    },
    async call(name, args) {
      const result = await ask('tools/call', { name, arguments: args ?? {} }, 'run the tool');
      const parts = Array.isArray(result.content) ? result.content : [];
      const written = parts
        .filter((/** @type {any} */ part) => part?.type === 'text' && typeof part.text === 'string')
        .map((/** @type {any} */ part) => part.text)
        .join('\n');
      return {
        text:
          written ||
          (result.structuredContent ? JSON.stringify(result.structuredContent) : '') ||
          'The tool returned nothing.',
        isError: result.isError === true,
      };
    },
  };
}

/**
 * A server's tools as the directory shows them. `readOnly` is the server's
 * own hint that a tool changes nothing; a tool without the hint is taken to
 * change things.
 *
 * @param {any[]} tools
 * @returns {McpTool[]}
 */
export function displayTools(tools) {
  return tools.map((tool) => ({
    name: text(tool.name, MAX_NAME_LENGTH),
    title: text(tool.title ?? tool.annotations?.title, MAX_NAME_LENGTH),
    description: text(tool.description, MAX_DESCRIPTION_LENGTH),
    readOnly: tool.annotations?.readOnlyHint === true,
  }));
}

/**
 * The tools a server offers, as the directory shows them.
 *
 * @param {string} url
 * @param {{token?: string | null, request?: PublicRequest}} [options]
 * @returns {Promise<McpTool[]>}
 */
export async function listTools(url, options = {}) {
  return displayTools(await (await openSession(url, options)).tools());
}
