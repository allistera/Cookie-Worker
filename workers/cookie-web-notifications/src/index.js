import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { createInternalEntrypoint } from '../../../shared/internal-entrypoint.js';
import { InboxHubCore, pushInboxLocal } from './inboxHub.js';
import worker from './worker.js';

/**
 * Per-user Durable Object holding hibernated WebSocket connections for
 * content-free inbox change pings (replaces Supabase Realtime).
 */
export class InboxHub extends DurableObject {
  /**
   * @param {DurableObjectState} ctx
   * @param {import('./sentry.js').NotificationsEnv} env
   */
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new InboxHubCore(ctx);
  }

  /** @param {string} ticket */
  async issueTicket(ticket) {
    return this.core.issueTicket(ticket);
  }

  /** @param {any} payload */
  async broadcast(payload) {
    return this.core.broadcast(payload);
  }

  /** @param {Request} request */
  async fetch(request) {
    return this.core.fetch(request);
  }

  /**
   * Read-only push channel: `ping`/`pong` is handled by setWebSocketAutoResponse
   * without waking the Durable Object; any other client frame is ignored.
   */
  async webSocketMessage() {}

  /** @param {WebSocket} ws @param {number} code */
  async webSocketClose(ws, code) {
    this.core.webSocketClose(ws, code);
  }

  /** @param {WebSocket} ws */
  async webSocketError(ws) {
    this.core.webSocketError(ws);
  }
}

/**
 * Service-binding-only RPC entrypoint for other Workers to push inbox pings
 * without a public endpoint or shared secret.
 */
export class InboxInternal extends WorkerEntrypoint {
  /**
   * @param {string} userId
   * @param {{ op: 'INSERT' | 'UPDATE' | 'DELETE' | 'REMINDER' | 'PUSH', event_id?: string | null }} payload
   */
  async push(userId, payload) {
    return pushInboxLocal(this.env, userId, payload);
  }
}

export const Internal = createInternalEntrypoint(worker);

export default worker;
