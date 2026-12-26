import { pushInboxPing } from '../../../shared/inboxPush.js';
import { retryWithFreshClient } from '../../../shared/transient-db.js';
import { captureHandledException } from './sentry.js';

// One tick's worth of deletions, so a backlog is spread over several ticks.
export const PURGE_LIMIT = 500;

// How many messages one tick starts or stops counting down.
const ARM_LIMIT = 5000;

/**
 * Soft-deletes short-lived mail (verification codes, promotions and similar)
 * that has passed the date message_expires_at() gives it (migration 0132).
 * That function holds every rule, and the reader's "Will be deleted" notice
 * calls it too.
 *
 * Nothing is deleted until it has been due to expire for a whole day without
 * a break, so its notice can be seen first. Each tick therefore also keeps
 * messages.expiry_armed_at in step: cleared on mail that is no longer due to
 * expire (it was starred, replied to, given a note), set on mail that newly
 * is. An old email that loses its protection is armed here and goes a day
 * later, not at once.
 *
 * Deletion is the same is_deleted flag the reader's Delete uses, and
 * search_indexed_at is cleared in the same statement so the drift sweep drops
 * the rows from Meilisearch.
 *
 * Most of what protects a message lives in other rows: a reply, a draft, a
 * note. Choosing locks the message and its conversation, which holds off
 * every such row (each has a foreign key to one of the two) as well as a star
 * or a Keep, and deleting is a second statement whose snapshot sees whatever
 * was committed before the locks were taken. A message being changed right
 * now is skipped and looked at again next tick.
 *
 * Errors are logged and swallowed: this runs under ctx.waitUntil on the
 * ingest cron alongside the other sweeps, and must never fail the tick. A
 * dropped Hyperdrive socket gets a fresh client and another go: every
 * statement is safe to repeat.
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
    const result = await retryWithFreshClient(
      () => makeSql(env.HYPERDRIVE.connectionString),
      (sql) =>
        sql.begin(async (tx) => {
          await tx`
            UPDATE messages SET expiry_armed_at = NULL
            WHERE id IN (
              SELECT m.id FROM messages m
              WHERE m.expiry_armed_at IS NOT NULL AND message_expiry_due(m.id) IS NULL
              LIMIT ${ARM_LIMIT}
              FOR UPDATE SKIP LOCKED
            )
          `;
          await tx`
            UPDATE messages SET expiry_armed_at = now()
            WHERE id IN (
              SELECT m.id
              FROM message_ai ai
              JOIN messages m ON m.id = ai.message_id
              JOIN users u ON u.id = m.user_id
              WHERE COALESCE(m.rule_expiry_type, ai.expiry_type) IS NOT NULL
                AND m.expiry_armed_at IS NULL
                -- All implied by message_expiry_due(), but cheap: they spare
                -- the function call for mail that cannot expire, which is
                -- all of it for an owner who has every type switched off.
                AND NOT m.is_deleted AND NOT m.is_kept AND NOT m.is_starred
                AND u.prefs -> 'emailExpiry' -> COALESCE(m.rule_expiry_type, ai.expiry_type) -> 'enabled' = 'true'::jsonb
                AND message_expiry_due(m.id) IS NOT NULL
              LIMIT ${ARM_LIMIT}
              FOR UPDATE OF m SKIP LOCKED
            )
          `;
          const candidates = await tx`
            SELECT m.id
            FROM messages m
            JOIN threads t ON t.id = m.thread_id
            WHERE m.expiry_armed_at <= now() - interval '1 day'
              AND message_expires_at(m.id) <= now()
            LIMIT ${PURGE_LIMIT}
            FOR UPDATE OF m, t SKIP LOCKED
          `;
          if (!candidates.length) return { deleted: 0, userIds: [] };
          const rows = await tx`
            UPDATE messages m
            SET is_deleted = true, expired_at = now(), search_indexed_at = NULL, expiry_armed_at = NULL
            WHERE m.id = ANY(${candidates.map((row) => String(row.id))}::uuid[])
              AND message_expires_at(m.id) <= now()
            RETURNING m.id, m.user_id
          `;
          return {
            deleted: rows.length,
            userIds: [...new Set(rows.map((row) => row.user_id).filter(Boolean))],
          };
        }),
    );
    if (result.deleted) {
      console.log(JSON.stringify({ event: 'expired_mail_purged', deleted: result.deleted }));
      await Promise.allSettled(
        result.userIds.map((userId) => pushInboxPing(env, userId, { op: 'UPDATE' })),
      );
    }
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
