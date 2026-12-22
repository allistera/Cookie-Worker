import { retryWithFreshClient } from '../../../shared/transient-db.js';
import { releaseStaleHeldTasks } from './ruleActions.js';
import { captureHandledException } from './sentry.js';

/**
 * Releases the tasks conditions rules held at storage time for mail whose
 * classification never finished, so a quota deferral or a permanent failure
 * cannot lose them (see releaseStaleHeldTasks). Runs on the ingest cron
 * alongside the other sweeps.
 *
 * Errors are logged and swallowed so the tick survives; a dropped Hyperdrive
 * socket gets a fresh client and another go, which is safe because a release
 * deletes the follow-ups it creates tasks from, in one transaction.
 *
 * @param {any} env
 * @param {{createSql?: (url: string) => any}} [deps]
 */
export async function sweepStaleHeldTasks(env, deps = {}) {
  const makeSql = deps.createSql;
  if (!makeSql) {
    console.log(JSON.stringify({ event: 'rule_tasks_sweep_misconfigured' }));
    return;
  }

  try {
    const count = await retryWithFreshClient(
      () => makeSql(env.HYPERDRIVE.connectionString),
      (sql) => releaseStaleHeldTasks(sql),
    );
    if (count > 0) console.log(JSON.stringify({ event: 'rule_tasks_released', count }));
  } catch (err) {
    console.log(
      JSON.stringify({
        event: 'rule_tasks_sweep_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    captureHandledException('rule_tasks_sweep', err, [env.HYPERDRIVE.connectionString]);
  }
}
