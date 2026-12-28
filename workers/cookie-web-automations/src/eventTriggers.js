// Event-based triggers for automations. Polls newly arrived, screened-in,
// non-spam emails on the existing 5-minute cron tick, deduplicating through
// automation_events so every matching email fires an automation at most once
// without needing any changes to mail-app-ingest.

import { isEventTrigger, normalizeTrigger } from './schedule.js';

const MAX_EVENT_DAYS_RETENTION = 7;

/** @param {string} value */
function escapeLike(value) {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Prepends concise event metadata to the automation's instruction so the agent
 * knows the exact email that triggered the run.
 *
 * @param {string} instruction
 * @param {{id: string, fromName?: string | null, fromAddress?: string | null, subject?: string | null, receivedAt?: Date | string | null}} email
 */
export function buildEventInstruction(instruction, email) {
  const sender = [email.fromName?.trim(), email.fromAddress ? `<${email.fromAddress}>` : '']
    .filter(Boolean)
    .join(' ');
  const received = email.receivedAt ? new Date(email.receivedAt).toISOString() : '';
  const lines = [
    'Trigger event: an email arrived.',
    `- Message ID: ${email.id}`,
    sender ? `- From: ${sender}` : '',
    `- Subject: ${email.subject?.trim() || '(no subject)'}`,
    received ? `- Received: ${received}` : '',
    '',
    instruction.trim(),
  ].filter((line, index, arr) => line !== '' || (index > 0 && arr[index - 1] !== ''));
  return lines.join('\n');
}

/**
 * Deletes old event dedupe rows so automation_events stays bounded.
 * @param {import('postgres').Sql} sql
 */
export async function pruneOldEvents(sql) {
  await sql`
    DELETE FROM automation_events
    WHERE created_at < now() - make_interval(days => ${MAX_EVENT_DAYS_RETENTION})
  `;
}

const SAMPLE_EVENT_LOOKBACK_MS = 30 * 86_400_000;

/**
 * Finds the most recent matching screened-in, non-spam email for an
 * email_received event trigger without writing anything to the database.
 * Used to preview an event-triggered automation during a dry run.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {import('./schedule.js').EventTrigger} trigger
 * @param {Date} now
 * @returns {Promise<{id: string, fromName: string | null, fromAddress: string | null, subject: string | null, receivedAt: string | Date | null} | null>}
 */
export async function findSampleEventEmail(sql, userId, trigger, now) {
  if (trigger.event !== 'email_received') return null;
  const since = new Date(now.getTime() - SAMPLE_EVENT_LOOKBACK_MS);
  const fromPattern = trigger.from ? `%${escapeLike(trigger.from)}%` : null;
  const subjectPattern = trigger.subject ? `%${escapeLike(trigger.subject)}%` : null;
  const labelFilter = trigger.label ?? null;

  const [message] = await sql`
    SELECT m.id, m.from_name AS "fromName", m.from_address AS "fromAddress",
           m.subject, COALESCE(m.released_at, m.created_at) AS "receivedAt"
    FROM messages m
    LEFT JOIN message_ai ai ON ai.message_id = m.id
    WHERE m.user_id = ${userId}
      AND NOT m.is_sent
      AND NOT m.is_deleted
      AND m.screening_status = 'allowed'
      AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
      AND NOT EXISTS (
        SELECT 1 FROM effective_sender_decision(m.user_id, m.from_address) sender
        WHERE sender.decision = 'blocked'
      )
      AND COALESCE(m.released_at, m.created_at) >= ${since}
      AND COALESCE(m.released_at, m.created_at) <= ${now}
      AND (
        ${fromPattern}::text IS NULL
        OR m.from_address ILIKE ${fromPattern} ESCAPE '\'
        OR COALESCE(m.from_name, '') ILIKE ${fromPattern} ESCAPE '\'
      )
      AND (
        ${subjectPattern}::text IS NULL
        OR COALESCE(m.subject, '') ILIKE ${subjectPattern} ESCAPE '\'
      )
      AND (
        ${labelFilter}::text IS NULL
        OR EXISTS (
          SELECT 1 FROM message_labels ml
          JOIN labels l ON l.id = ml.label_id AND l.user_id = m.user_id
          WHERE ml.message_id = m.id AND lower(l.name) = lower(${labelFilter})
        )
      )
    ORDER BY COALESCE(m.released_at, m.created_at) DESC, m.id DESC
    LIMIT 1
  `;
  if (!message) return null;
  return {
    id: String(message.id),
    fromName: message.fromName ?? null,
    fromAddress: message.fromAddress ?? null,
    subject: message.subject ?? null,
    receivedAt: message.receivedAt ?? null,
  };
}

/**
 * Finds and atomically claims one matching email event across enabled
 * event-triggered automations. Returns null when nothing is waiting.
 *
 * @param {import('postgres').Sql} sql
 * @param {Date} now
 * @param {import('./runner.js').Report} report
 * @returns {Promise<{automation: import('./runner.js').RunnableAutomation, runId: string} | null>}
 */
export async function claimNextEventRun(sql, now, report) {
  return sql.begin(async (tx) => {
    const candidates = await tx`
      SELECT a.id, a.user_id AS "userId", lower(u.email) AS email, a.handler, a.instruction,
             a.trigger, a.mcp_servers AS "mcpServers", a.event_cursor_at AS "eventCursorAt",
             COALESCE((to_jsonb(a)->>'use_cookie_mcp')::boolean, true) AS "useCookieMcp"
      FROM automations a
      JOIN users u ON u.id = a.user_id
      WHERE a.enabled
        AND a.trigger->>'type' = 'event'
        AND NOT EXISTS (
          SELECT 1 FROM automation_runs r
          WHERE r.automation_id = a.id AND r.status = 'running'
        )
      ORDER BY a.updated_at ASC, a.id ASC
      LIMIT 20
      FOR UPDATE OF a SKIP LOCKED
    `;

    for (const row of candidates) {
      let trigger;
      try {
        trigger = normalizeTrigger(row.trigger);
      } catch (error) {
        report('event_trigger', error, { handler: row.handler });
        await tx`
          UPDATE automations SET enabled = false, updated_at = now()
          WHERE id = ${row.id}
        `;
        continue;
      }
      if (!isEventTrigger(trigger) || trigger.event !== 'email_received') continue;

      const since = row.eventCursorAt
        ? new Date(Math.max(new Date(row.eventCursorAt).getTime(), now.getTime() - 86_400_000))
        : now;
      const fromPattern = trigger.from ? `%${escapeLike(trigger.from)}%` : null;
      const subjectPattern = trigger.subject ? `%${escapeLike(trigger.subject)}%` : null;
      const labelFilter = trigger.label ?? null;

      const [message] = await tx`
        SELECT m.id, m.from_name AS "fromName", m.from_address AS "fromAddress",
               m.subject, COALESCE(m.released_at, m.created_at) AS "receivedAt"
        FROM messages m
        LEFT JOIN message_ai ai ON ai.message_id = m.id
        WHERE m.user_id = ${row.userId}
          AND NOT m.is_sent
          AND NOT m.is_deleted
          AND m.screening_status = 'allowed'
          AND COALESCE(ai.spam_verdict, 'inbox') <> 'spam'
          AND (ai.status IS DISTINCT FROM 'pending' OR ai.created_at <= now() - interval '5 minutes')
          AND NOT EXISTS (
            SELECT 1 FROM effective_sender_decision(m.user_id, m.from_address) sender
            WHERE sender.decision = 'blocked'
          )
          AND COALESCE(m.released_at, m.created_at) >= ${since}
          AND COALESCE(m.released_at, m.created_at) <= ${now}
          AND (
            ${fromPattern}::text IS NULL
            OR m.from_address ILIKE ${fromPattern} ESCAPE '\'
            OR COALESCE(m.from_name, '') ILIKE ${fromPattern} ESCAPE '\'
          )
          AND (
            ${subjectPattern}::text IS NULL
            OR COALESCE(m.subject, '') ILIKE ${subjectPattern} ESCAPE '\'
          )
          AND (
            ${labelFilter}::text IS NULL
            OR EXISTS (
              SELECT 1 FROM message_labels ml
              JOIN labels l ON l.id = ml.label_id AND l.user_id = m.user_id
              WHERE ml.message_id = m.id AND lower(l.name) = lower(${labelFilter})
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM automation_events e
            WHERE e.automation_id = ${row.id} AND e.event_key = m.id::text
          )
        ORDER BY COALESCE(m.released_at, m.created_at) ASC, m.id ASC
        LIMIT 1
      `;
      if (!message) continue;

      const [recorded] = await tx`
        INSERT INTO automation_events (automation_id, event_key)
        VALUES (${row.id}, ${String(message.id)})
        ON CONFLICT (automation_id, event_key) DO NOTHING
        RETURNING event_key
      `;
      if (!recorded) continue;

      const [run] = await tx`
        INSERT INTO automation_runs (automation_id, user_id, trigger)
        VALUES (${row.id}, ${row.userId}, 'event')
        RETURNING id
      `;

      return {
        automation: /** @type {import('./runner.js').RunnableAutomation} */ ({
          id: row.id,
          userId: row.userId,
          email: row.email,
          handler: row.handler,
          instruction: buildEventInstruction(row.instruction, {
            id: String(message.id),
            fromName: message.fromName,
            fromAddress: message.fromAddress,
            subject: message.subject,
            receivedAt: message.receivedAt,
          }),
          trigger,
          mcpServers: row.mcpServers,
          useCookieMcp: row.useCookieMcp,
        }),
        runId: String(run.id),
      };
    }
    return null;
  });
}
