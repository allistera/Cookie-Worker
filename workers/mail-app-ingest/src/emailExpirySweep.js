import { retryWithFreshClient } from '../../../shared/transient-db.js';
import { captureHandledException } from './sentry.js';

// One tick's worth of deletions, so a backlog is spread over several ticks.
export const PURGE_LIMIT = 500;

/**
 * Soft-deletes short-lived mail (verification codes, promotions and similar)
 * that has passed the date message_expires_at() gives it (migration 0132).
 * That function holds every rule, and the reader's "Will be deleted" notice
 * calls it too.
 *
 * Deletion is the same is_deleted flag the reader's Delete uses, and
 * search_indexed_at is cleared in the same statement so the drift sweep drops
 * the rows from Meilisearch.
 *
 * Most of what protects a message lives in other rows: a reply, a draft, a
 * note. Choosing and deleting are therefore two statements: the second one's
 * snapshot sees whatever was committed since the first, and the row locks
 * hold off a star or a Keep in between. A message being changed right now is
 * skipped and looked at again next tick.
 *
 * Errors are logged and swallowed: this runs under ctx.waitUntil on the
 * ingest cron alongside the other sweeps, and must never fail the tick. A
 * dropped Hyperdrive socket gets a fresh client and another go: rows already
 * deleted are excluded, so a re-run is safe.
 *
 * @param {any} env
 * @param {{createSql?: (url: string) => any}} [deps]
 */
export async function purgeExpiredMail(env, deps = {}) {
  const makeSql = deps.createSql;
  if (!makeSql) {
    console.log(JSON.stringify({ event: 'expired_mail_purge_misconfigured' }));
    return;
  }

  try {
    const deleted = await retryWithFreshClient(
      () => makeSql(env.HYPERDRIVE.connectionString),
      (sql) =>
        sql.begin(async (tx) => {
          const candidates = await tx`
            SELECT m.id
            FROM message_ai ai
            JOIN messages m ON m.id = ai.message_id
            WHERE ai.expiry_type IS NOT NULL
              -- All implied by message_expires_at(), but cheap: they spare the
              -- function call for mail that cannot have expired.
              AND NOT m.is_deleted AND NOT m.is_kept AND NOT m.is_starred
              AND m.created_at < now() - interval '1 day'
              AND message_expires_at(m.id) <= now()
            LIMIT ${PURGE_LIMIT}
            FOR UPDATE OF m SKIP LOCKED
          `;
          if (!candidates.length) return 0;
          const rows = await tx`
            UPDATE messages m
            SET is_deleted = true, search_indexed_at = NULL
            WHERE m.id = ANY(${candidates.map((row) => String(row.id))}::uuid[])
              AND message_expires_at(m.id) <= now()
            RETURNING m.id
          `;
          return rows.length;
        }),
    );
    if (deleted) console.log(JSON.stringify({ event: 'expired_mail_purged', deleted }));
  } catch (err) {
    console.log(
      JSON.stringify({
        event: 'expired_mail_purge_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    captureHandledException('expired_mail_purge', err, [env.HYPERDRIVE.connectionString]);
  }
}
