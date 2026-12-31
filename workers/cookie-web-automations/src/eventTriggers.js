// Event-based triggers for automations. Polls newly arrived, screened-in,
// non-spam emails on the existing 5-minute cron tick, deduplicating through
// automation_events so every matching email fires an automation at most once
// without needing any changes to mail-app-ingest.

import { escapeLike } from '../../../shared/like-pattern.js';
import { isEventTrigger, normalizeTrigger } from './schedule.js';

const MAX_EVENT_DAYS_RETENTION = 7;
// How far behind now the cursor stays, so mail that becomes eligible late (AI
// enrichment still pending, a label added by a retried classification) is
// still found by a later tick. automation_events keeps it from firing twice.
const CURSOR_OVERLAP_MS = 30 * 60_000;
const MAX_CHAIN_OUTPUT_LENGTH = 2000;
const MAX_EVENT_FIELD_LENGTH = 500;
const MAX_CHAINED_CHILDREN = 10;

/** @param {unknown} value @param {number} [max] */
const capped = (value, max = MAX_EVENT_FIELD_LENGTH) =>
  String(value ?? '')
    .replaceAll('\0', '')
    .trim()
    .slice(0, max)
    .toWellFormed();

/**
 * What a run is told about the email that started it. The sender chose most of
 * it, so it is data for the agent to read (agent.js sends it apart from the
 * task) and never part of the owner's instruction.
 *
 * @param {{id: string, fromName?: string | null, fromAddress?: string | null, subject?: string | null, receivedAt?: Date | string | null}} email
 */
export function emailEventData(email) {
  const sender = [email.fromName?.trim(), email.fromAddress ? `<${email.fromAddress}>` : '']
    .filter(Boolean)
    .join(' ');
  return {
    event: 'email_received',
    messageId: email.id,
    from: capped(sender) || '(unknown sender)',
    subject: capped(email.subject) || '(no subject)',
    ...(email.receivedAt ? { receivedAt: new Date(email.receivedAt).toISOString() } : {}),
  };
}

/**
 * What a chained run is told about the run before it. That run may have read
 * mail, so its words are data too, as in emailEventData.
 *
 * @param {{automationName: string, summary?: string | null, output?: string | null}} source
 */
export function chainEventData(source) {
  const summary = capped(source.summary);
  const full = String(source.output ?? '').trim();
  const output = capped(full, MAX_CHAIN_OUTPUT_LENGTH);
  return {
    event: 'automation_succeeded',
    automationName: capped(source.automationName),
    ...(summary ? { summary } : {}),
    ...(output
      ? {
          output: full.length > MAX_CHAIN_OUTPUT_LENGTH ? `${output}\n[Output truncated.]` : output,
        }
      : {}),
  };
}

/**
 * Read-only list of enabled automations chained after `sourceAutomationId`.
 * Used both for dry-run previews and as a cheap pre-check before opening a
 * claim transaction when a run finishes.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} sourceAutomationId
 */
export async function listChainedAutomations(sql, userId, sourceAutomationId) {
  return sql`
    SELECT a.id, a.name, a.user_id AS "userId", lower(u.email) AS email, a.handler,
           a.instruction, a.trigger, a.mcp_servers AS "mcpServers",
           COALESCE((to_jsonb(a)->>'use_cookie_mcp')::boolean, true) AS "useCookieMcp"
    FROM automations a
    JOIN users u ON u.id = a.user_id
    WHERE a.user_id = ${userId}
      AND a.enabled
      AND a.id <> ${sourceAutomationId}
      AND a.trigger->>'type' = 'event'
      AND a.trigger->>'event' = 'automation_succeeded'
      AND a.trigger->>'sourceAutomationId' = ${sourceAutomationId}
      AND NOT EXISTS (
        SELECT 1 FROM automation_runs r
        WHERE r.automation_id = a.id AND r.status = 'running'
      )
    ORDER BY a.created_at ASC, a.id ASC
    LIMIT ${MAX_CHAINED_CHILDREN}
  `;
}

/**
 * Atomically claims every enabled automation chained after a succeeded parent
 * run. Deduplicates through `automation_events` with key `run:<parentRunId>` so
 * Workflow retries can never dispatch the same chained child twice.
 *
 * @param {import('postgres').Sql} sql
 * @param {import('./runner.js').RunnableAutomation} parent
 * @param {string} parentRunId
 * @param {{summary: string}} outcome
 * @param {string} output
 * @returns {Promise<{automation: import('./runner.js').RunnableAutomation, runId: string}[]>}
 */
export async function claimChainedRuns(sql, parent, parentRunId, outcome, output) {
  const candidates = await listChainedAutomations(sql, parent.userId, parent.id);
  if (!candidates.length) return [];

  let parentName = String(parent.name ?? '').trim();
  if (!parentName) {
    const [row] = await sql`
      SELECT name FROM automations WHERE id = ${parent.id} AND user_id = ${parent.userId}
    `;
    parentName = String(row?.name ?? '').trim() || 'Previous automation';
  }
  const eventKey = `run:${parentRunId}`;

  return sql.begin(async (tx) => {
    /** @type {{automation: import('./runner.js').RunnableAutomation, runId: string}[]} */
    const claimed = [];
    for (const row of candidates) {
      let trigger;
      try {
        trigger = normalizeTrigger(row.trigger);
      } catch {
        continue;
      }
      const [recorded] = await tx`
        INSERT INTO automation_events (automation_id, event_key)
        VALUES (${row.id}, ${eventKey})
        ON CONFLICT (automation_id, event_key) DO NOTHING
        RETURNING event_key
      `;
      if (!recorded) continue;

      const [run] = await tx`
        WITH locked AS (
          SELECT id FROM automations
          WHERE id = ${row.id} AND user_id = ${row.userId} AND enabled
          FOR UPDATE SKIP LOCKED
        )
        INSERT INTO automation_runs (automation_id, user_id, trigger)
        SELECT l.id, ${row.userId}, 'event'
        FROM locked l
        WHERE NOT EXISTS (
          SELECT 1 FROM automation_runs WHERE automation_id = l.id AND status = 'running'
        )
        RETURNING id
      `;
      if (!run) continue;

      claimed.push({
        automation: /** @type {import('./runner.js').RunnableAutomation} */ ({
          id: String(row.id),
          name: String(row.name ?? ''),
          userId: String(row.userId),
          email: String(row.email),
          handler: String(row.handler),
          instruction: String(row.instruction ?? ''),
          eventData: chainEventData({
            automationName: parentName,
            summary: outcome.summary,
            output,
          }),
          trigger,
          runTrigger: 'event',
          triggerInput: {
            type: 'automation_succeeded',
            automationName: parentName,
            parentRunId,
            ...(String(outcome.summary ?? '').trim()
              ? { summary: String(outcome.summary).trim() }
              : {}),
          },
          mcpServers: row.mcpServers,
          useCookieMcp: row.useCookieMcp,
        }),
        runId: String(run.id),
      });
    }
    return claimed;
  });
}

/**
 * Finds the source automation and its most recent successful run so a dry run
 * of a chained automation can preview against real upstream output.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} sourceAutomationId
 */
export async function findSampleChainRun(sql, userId, sourceAutomationId) {
  const [source] = await sql`
    SELECT id, name FROM automations WHERE id = ${sourceAutomationId} AND user_id = ${userId}
  `;
  if (!source) return null;
  const [lastRun] = await sql`
    SELECT summary, finished_at AS "finishedAt",
           to_jsonb(automation_runs)->'details'->>'output' AS output
    FROM automation_runs
    WHERE automation_id = ${sourceAutomationId}
      AND user_id = ${userId}
      AND status = 'succeeded'
    ORDER BY finished_at DESC NULLS LAST, started_at DESC
    LIMIT 1
  `;
  return {
    automationId: String(source.id),
    automationName: String(source.name),
    lastRun: lastRun
      ? {
          summary: String(lastRun.summary ?? ''),
          output: String(lastRun.output ?? ''),
          finishedAt: lastRun.finishedAt ? new Date(lastRun.finishedAt).toISOString() : '',
        }
      : null,
  };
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
      SELECT a.id, a.name, a.user_id AS "userId", lower(u.email) AS email, a.handler, a.instruction,
             a.trigger, a.mcp_servers AS "mcpServers", a.event_cursor_at AS "eventCursorAt",
             COALESCE((to_jsonb(a)->>'use_cookie_mcp')::boolean, true) AS "useCookieMcp"
      FROM automations a
      JOIN users u ON u.id = a.user_id
      WHERE a.enabled
        AND a.trigger->>'type' = 'event'
        AND COALESCE(a.trigger->>'event', 'email_received') = 'email_received'
        AND NOT EXISTS (
          SELECT 1 FROM automation_runs r
          WHERE r.automation_id = a.id AND r.status = 'running'
        )
      ORDER BY COALESCE(a.event_cursor_at, a.updated_at) ASC, a.id ASC
      LIMIT 100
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

      // The cursor only passes mail this automation has seen or can no longer
      // see: a run handles one email, so the rest of a burst must stay ahead of
      // it. A null cursor (never set) starts now, not at the overlap.
      const advanceCursor = (/** @type {Date | string | null} */ seenUntil = null) => {
        const caughtUp = now.getTime() - CURSOR_OVERLAP_MS;
        const until = new Date(
          seenUntil ? Math.min(new Date(seenUntil).getTime(), caughtUp) : caughtUp,
        );
        return tx`
          UPDATE automations
          SET event_cursor_at = GREATEST(COALESCE(event_cursor_at, ${now}), ${until})
          WHERE id = ${row.id}
        `;
      };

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
      if (!message) {
        await advanceCursor();
        continue;
      }

      const [recorded] = await tx`
        INSERT INTO automation_events (automation_id, event_key)
        VALUES (${row.id}, ${String(message.id)})
        ON CONFLICT (automation_id, event_key) DO NOTHING
        RETURNING event_key
      `;
      if (!recorded) continue;

      await advanceCursor(message.receivedAt);
      const [run] = await tx`
        INSERT INTO automation_runs (automation_id, user_id, trigger)
        VALUES (${row.id}, ${row.userId}, 'event')
        RETURNING id
      `;

      const sender = [
        message.fromName?.trim(),
        message.fromAddress ? `<${message.fromAddress}>` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const receivedAt = message.receivedAt ? new Date(message.receivedAt).toISOString() : '';

      return {
        automation: /** @type {import('./runner.js').RunnableAutomation} */ ({
          id: row.id,
          name: row.name,
          userId: row.userId,
          email: row.email,
          handler: row.handler,
          instruction: row.instruction,
          eventData: emailEventData({
            id: String(message.id),
            fromName: message.fromName,
            fromAddress: message.fromAddress,
            subject: message.subject,
            receivedAt: message.receivedAt,
          }),
          trigger,
          runTrigger: 'event',
          triggerInput: {
            type: 'email_received',
            messageId: String(message.id),
            from: sender || '(unknown sender)',
            subject: message.subject?.trim() || '(no subject)',
            ...(receivedAt ? { receivedAt } : {}),
          },
          mcpServers: row.mcpServers,
          useCookieMcp: row.useCookieMcp,
        }),
        runId: String(run.id),
      };
    }
    return null;
  });
}
