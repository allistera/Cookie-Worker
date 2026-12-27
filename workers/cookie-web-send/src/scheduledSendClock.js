// Exact-time delivery for "Send Later". One Durable Object, addressed by a
// fixed name, keeps a single alarm set to the earliest pending send. Queuing
// a send arms it (worker.js, in waitUntil); when it fires it runs the same
// claim-and-deliver core the flush route uses, then re-arms from the next
// eligible delivery. Expired leases and the
// housekeeping sweeps stay with the scheduled-send-flusher cron, so a send
// that keeps failing can never make this alarm spin, and a lost alarm costs
// at most one cron interval.

import { endSql } from '../../../shared/db.js';
import { runWithSqlMetrics } from '../../../shared/sqlMetrics.js';
import { resolveSecrets } from '../../../shared/secrets.js';
import { createSendServices, createSql } from './worker.js';
import { flushDueScheduledSends } from './scheduled.js';

export class ScheduledSendClock {
  /**
   * Only the alarm storage and waitUntil of DurableObjectState are used, so
   * that is all the type asks for; tests pass a fake with just those.
   * @param {{storage: {getAlarm: () => Promise<number | null>, setAlarm: (at: number) => Promise<void>}, waitUntil: (promise: Promise<unknown>) => void}} state
   * @param {any} env
   * @param {{createSql?: typeof createSql, flush?: typeof flushDueScheduledSends, createServices?: (env: any, ctx: any) => import('./outbound.js').SendServices}} [deps]
   */
  constructor(state, env, deps = {}) {
    this.state = state;
    this.env = env;
    this.deps = {
      createSql: deps.createSql ?? createSql,
      flush: deps.flush ?? flushDueScheduledSends,
      createServices: deps.createServices ?? createSendServices,
    };
  }

  /**
   * POST /arm with `{ at: <ISO timestamp> }`: alarm moves earlier, never later.
   * @param {Request} request
   */
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/arm' || request.method !== 'POST') {
      return new Response('Not Found', { status: 404 });
    }
    /** @type {any} */
    let body;
    try {
      body = await request.json();
    } catch {
      body = null;
    }
    const at = Date.parse(String(body?.at ?? ''));
    if (Number.isNaN(at)) {
      return Response.json({ error: 'at must be an ISO timestamp' }, { status: 400 });
    }
    await this.armAt(at);
    return new Response(null, { status: 204 });
  }

  /** @param {number} at epoch ms; a time already gone fires now */
  async armAt(at) {
    const target = Math.max(at, Date.now());
    const current = await this.state.storage.getAlarm();
    if (current === null || current === undefined || target < current) {
      await this.state.storage.setAlarm(target);
    }
  }

  // An alarm starts outside the Worker's wrapped handlers, so it opens the
  // query-metrics scope those handlers get from withSqlMetrics itself.
  alarm() {
    return runWithSqlMetrics(this.env, 'cookie-web-send', 'alarm', () => this.runAlarm());
  }

  async runAlarm() {
    const env = await resolveSecrets(this.env);
    const sql = this.deps.createSql(env.HYPERDRIVE.connectionString);
    try {
      try {
        await this.deps.flush(sql, this.deps.createServices(env, /** @type {any} */ (this.state)));
      } catch (err) {
        console.log(
          JSON.stringify({
            event: 'scheduled_send_alarm_failed',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      await this.rearmFromDatabase(sql);
    } finally {
      await endSql(sql);
    }
  }

  /**
   * The next send still ahead of us. Rows already due but not yet delivered
   * (a retry, an expired lease) are the cron's, not the alarm's.
   * @param {import('postgres').Sql} sql
   */
  async rearmFromDatabase(sql) {
    const [row] = await sql`
      SELECT min(GREATEST(scheduled_for, retry_at)) AS next
      FROM scheduled_sends
      WHERE status = 'pending'
    `;
    const next = row?.next ? new Date(row.next).getTime() : NaN;
    if (!Number.isNaN(next)) await this.armAt(next <= Date.now() ? Date.now() + 5000 : next);
  }
}
