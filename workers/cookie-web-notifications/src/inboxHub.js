// Pure logic for the per-user InboxHub Durable Object (WebSocket Hibernation
// API). Kept free of `cloudflare:workers` imports so unit tests run directly
// in Node Vitest; src/index.js wraps this in `extends DurableObject`.

import { normalizeInboxPayload } from '../../../shared/inboxPush.js';
import { validId } from '../../../shared/pagination.js';

export const WS_TICKET_TTL_MS = 30_000;
const WS_TICKET_RE = /^[0-9a-f]{64}$/;
const MAX_STORED_TICKETS = 32;

/**
 * Generates a single-use 256-bit random hex ticket for upgrading to `/ws`
 * without placing an Auth0 token in the WebSocket URL.
 *
 * @returns {string}
 */
export function generateWsTicket() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** @param {unknown} value @returns {value is string} */
export function isValidWsTicket(value) {
  return typeof value === 'string' && WS_TICKET_RE.test(value);
}

/** @param {unknown} value @returns {value is string} */
export function isValidWsUserId(value) {
  return validId(value);
}

/**
 * Safe close code for acknowledging WebSocket close frames. Reserved codes
 * (1005, 1006, 1015) throw `InvalidAccessError` if passed back to `ws.close()`.
 *
 * @param {number} code
 * @returns {number}
 */
export function safeCloseCode(code) {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
}

/**
 * Best-effort push directly to the local `INBOX_HUB` Durable Object binding
 * inside `cookie-web-notifications`, returning how many connected sockets
 * received the ping. Never throws.
 *
 * @param {any} env
 * @param {string | null | undefined} userId
 * @param {{ op: 'INSERT' | 'UPDATE' | 'DELETE' | 'REMINDER' | 'PUSH', event_id?: string | null }} payload
 * @returns {Promise<number>}
 */
export async function pushInboxLocalCount(env, userId, payload) {
  if (!env?.INBOX_HUB || !validId(userId)) return 0;
  const normalized = normalizeInboxPayload(payload);
  if (!normalized) return 0;
  try {
    const stub = env.INBOX_HUB.getByName(userId);
    const delivered = await stub.broadcast(normalized);
    return Number(delivered ?? 0);
  } catch (err) {
    console.log(
      JSON.stringify({
        event: 'inbox_local_push_failed',
        op: normalized.op,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return 0;
  }
}

/**
 * Best-effort push directly to the local `INBOX_HUB` Durable Object binding
 * inside `cookie-web-notifications`. Never throws.
 *
 * @param {any} env
 * @param {string | null | undefined} userId
 * @param {{ op: 'INSERT' | 'UPDATE' | 'DELETE' | 'REMINDER' | 'PUSH', event_id?: string | null }} payload
 * @returns {Promise<boolean>}
 */
export async function pushInboxLocal(env, userId, payload) {
  if (!env?.INBOX_HUB || !validId(userId)) return false;
  const normalized = normalizeInboxPayload(payload);
  if (!normalized) return false;
  try {
    const stub = env.INBOX_HUB.getByName(userId);
    await stub.broadcast(normalized);
    return true;
  } catch (err) {
    console.log(
      JSON.stringify({
        event: 'inbox_local_push_failed',
        op: normalized.op,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return false;
  }
}

/**
 * Minimal storage/runtime surface used by InboxHubCore, matching Cloudflare's
 * DurableObjectState for SQLite-backed Durable Objects with WebSocket
 * Hibernation.
 *
 * @typedef {{
 *   storage: {
 *     sql: {
 *       exec: (query: string, ...bindings: any[]) => { toArray: () => any[] },
 *     },
 *   },
 *   acceptWebSocket: (ws: WebSocket) => void,
 *   getWebSockets: () => WebSocket[],
 *   setWebSocketAutoResponse: (pair: any) => void,
 *   blockConcurrencyWhile: <T>(fn: () => Promise<T>) => Promise<T>,
 * }} InboxHubState
 */

export class InboxHubCore {
  /**
   * @param {InboxHubState} ctx
   * @param {{ now?: () => number, createPair?: () => [WebSocket, WebSocket], createAutoResponsePair?: (req: string, res: string) => any }} [deps]
   */
  constructor(ctx, deps = {}) {
    this.ctx = ctx;
    this.now = deps.now ?? (() => Date.now());
    this.createPair =
      deps.createPair ??
      (() => {
        const pair = new WebSocketPair();
        return /** @type {[WebSocket, WebSocket]} */ (Object.values(pair));
      });
    this.createAutoResponsePair =
      deps.createAutoResponsePair ?? ((req, res) => new WebSocketRequestResponsePair(req, res));

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ws_tickets (
        ticket TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )
    `);
    // Handle client keep-alive pings without waking the hibernated DO.
    this.ctx.setWebSocketAutoResponse(this.createAutoResponsePair('ping', 'pong'));
  }

  /**
   * Stores a short-lived, single-use upgrade ticket in SQLite storage so it
   * survives hibernation/eviction between `POST /ws-ticket` and `GET /ws`.
   *
   * @param {string} ticket
   * @returns {boolean}
   */
  issueTicket(ticket) {
    if (!isValidWsTicket(ticket)) return false;
    const now = this.now();
    this.ctx.storage.sql.exec('DELETE FROM ws_tickets WHERE expires_at <= ?', now);
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO ws_tickets (ticket, expires_at) VALUES (?, ?)',
      ticket,
      now + WS_TICKET_TTL_MS,
    );
    // Bound table size if a client requests tickets repeatedly without opening sockets.
    this.ctx.storage.sql.exec(
      `DELETE FROM ws_tickets WHERE ticket NOT IN (
        SELECT ticket FROM ws_tickets ORDER BY expires_at DESC LIMIT ?
      )`,
      MAX_STORED_TICKETS,
    );
    return true;
  }

  /**
   * Atomically consumes a ticket iff it exists and has not expired.
   *
   * @param {string} ticket
   * @returns {boolean}
   */
  consumeTicket(ticket) {
    if (!isValidWsTicket(ticket)) return false;
    const rows = this.ctx.storage.sql
      .exec(
        'DELETE FROM ws_tickets WHERE ticket = ? AND expires_at > ? RETURNING ticket',
        ticket,
        this.now(),
      )
      .toArray();
    return rows.length === 1;
  }

  /**
   * Broadcasts a normalized, content-free inbox ping to all connected sockets
   * for this user. Dead sockets are ignored and closed best-effort.
   *
   * @param {any} payload
   * @returns {number} Number of sockets the ping was sent to.
   */
  broadcast(payload) {
    const normalized = normalizeInboxPayload(payload);
    if (!normalized) return 0;
    const message = JSON.stringify(normalized);
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
        delivered += 1;
      } catch {
        try {
          ws.close(1011, 'send failed');
        } catch {
          // Socket already closed.
        }
      }
    }
    return delivered;
  }

  /**
   * Handles a validated WebSocket upgrade request from the Worker entrypoint.
   *
   * @param {Request} request
   * @returns {Response}
   */
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/ws') {
      return new Response('Not Found', { status: 404 });
    }
    if (request.method !== 'GET') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET' } });
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }
    const ticket = url.searchParams.get('ticket');
    if (!this.consumeTicket(ticket ?? '')) {
      return new Response('Unauthorized', { status: 401 });
    }
    const [client, server] = this.createPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** @param {WebSocket} ws @param {number} code */
  webSocketClose(ws, code) {
    try {
      ws.close(safeCloseCode(code), 'closed');
    } catch {
      // Socket already closed.
    }
  }

  /** @param {WebSocket} ws */
  webSocketError(ws) {
    try {
      ws.close(1011, 'error');
    } catch {
      // Socket already closed.
    }
  }
}
