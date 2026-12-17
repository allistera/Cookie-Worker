import { expiryDeadline } from '../../../shared/emailExpiry.js';
import { retryWithFreshClient } from '../../../shared/transient-db.js';
import { captureHandledException } from './sentry.js';

/** @param {any} env @param {{createSql: (url: string) => import('postgres').Sql}} deps */
export async function purgeExpiredEmails(env, { createSql }) {
  try {
    // Skip mail and preferences currently being edited. Lock both for the
    // duration of this single statement, including the final soft delete.
    await retryWithFreshClient(
      () => createSql(env.HYPERDRIVE.connectionString),
      (sql) => sql`
        WITH expired AS (
          SELECT m.id FROM users u
          JOIN messages m ON m.user_id = u.id
          JOIN message_ai ai ON ai.message_id = m.id
          LEFT JOIN email_categories c ON c.id = m.category_id AND c.user_id = m.user_id
          WHERE u.prefs -> 'emailExpiry' <> '{}'::jsonb
            AND NOT m.is_deleted AND NOT m.is_sent AND NOT m.is_archived AND NOT m.is_starred
            AND m.created_at <= now() - interval '24 hours'
            AND ${expiryDeadline(sql)} <= now()
          ORDER BY m.created_at, m.id LIMIT 500
          FOR UPDATE OF m, u SKIP LOCKED
        )
        UPDATE messages m SET is_deleted = true, search_indexed_at = NULL
        FROM expired WHERE m.id = expired.id
      `,
    );
  } catch (err) {
    captureHandledException('email_expiry', err, [env.HYPERDRIVE.connectionString]);
  }
}
