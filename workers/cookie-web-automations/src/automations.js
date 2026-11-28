// The Automations app's API: the person's automations, and what they did.
//
//   GET    /automations        the caller's automations
//   POST   /automations        { handler, trigger, name? }
//   PATCH  /automations        { id, name?, enabled?, trigger? }
//   DELETE /automations        { id }
//   POST   /automations/run    { id } — run it now and answer with the run
//   GET    /automation-runs    the caller's latest runs, newest first
//
// A system automation (systemAutomations.js) is listed and can be run, but
// its schedule and switch belong to a setting elsewhere: creating, changing
// or deleting one here is refused.

import { HANDLERS } from './handlers.js';
import { executeRun } from './runner.js';
import { nextRunAt, normalizeTrigger, TriggerError } from './schedule.js';
import { syncSystemAutomations } from './systemAutomations.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_NAME_LENGTH = 120;
// Far more than the built-in jobs give a use for; it keeps one account from
// filling every cron tick.
const MAX_AUTOMATIONS = 20;
const MAX_RUNS_LISTED = 30;
// An hourly job would otherwise fill the whole list within a day and push
// every other automation's runs out of it.
const MAX_RUNS_PER_AUTOMATION = 5;
const MANAGED_ELSEWHERE = 'This automation is managed in Settings';

/** @param {string} message @param {number} [status] */
function refuse(message, status = 400) {
  return Response.json({ error: message }, { status });
}

/** @param {unknown} value */
function cleanName(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_NAME_LENGTH) : '';
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {{OWNER_EMAIL?: string}} env
 * @param {Date} now
 * @param {import('./runner.js').Report} report
 */
export async function listAutomations(sql, userId, env, now, report) {
  // Brought in step with Settings first, so a schedule changed there a
  // moment ago is what the list shows. The list is still worth answering
  // when that upkeep fails; the next tick tries again.
  try {
    await syncSystemAutomations(sql, env, now, userId);
  } catch (error) {
    report('system_automations', error);
  }
  const automations = await sql`
    SELECT id, name, handler, trigger, enabled, next_run_at AS "nextRunAt",
           created_at AS "createdAt", system
    FROM automations
    WHERE user_id = ${userId}
    ORDER BY system, created_at, id
  `;
  return Response.json({ automations }, { headers: { 'Cache-Control': 'no-store' } });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {Date} now
 */
export async function createAutomation(sql, userId, body, now) {
  const handler = typeof body?.handler === 'string' ? body.handler : '';
  if (!Object.hasOwn(HANDLERS, handler) || HANDLERS[handler].system) {
    return refuse('handler is not a known automation');
  }
  let trigger;
  try {
    trigger = normalizeTrigger(body.trigger);
  } catch (error) {
    if (error instanceof TriggerError) return refuse(error.message);
    throw error;
  }
  if (Object.hasOwn(body, 'name') && !cleanName(body.name)) return refuse('name cannot be empty');
  const name = cleanName(body.name) || HANDLERS[handler].name;
  // The count and the insert are one decision, so they run under a lock on
  // the account: two saves at once cannot both see room for the last one.
  // (Seeds 1 and 2 of this per-user lock belong to cookie-web-tasks.)
  /** @type {any} */
  const automation = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 3))`;
    const [{ count }] = await tx`
      SELECT count(*)::int AS count FROM automations WHERE user_id = ${userId} AND NOT system
    `;
    if (count >= MAX_AUTOMATIONS) return null;
    const [created] = await tx`
      INSERT INTO automations (user_id, name, handler, trigger, next_run_at)
      VALUES (${userId}, ${name}, ${handler}, ${sql.json(trigger)}, ${nextRunAt(trigger, now)})
      RETURNING id, name, handler, trigger, enabled, next_run_at AS "nextRunAt",
                created_at AS "createdAt", system
    `;
    return created;
  });
  if (!automation) return refuse(`An account can have ${MAX_AUTOMATIONS} automations`, 409);
  return Response.json({ automation }, { status: 201 });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {Date} now
 */
export async function updateAutomation(sql, userId, body, now) {
  const id = typeof body?.id === 'string' && UUID.test(body.id) ? body.id : null;
  if (!id) return refuse('A valid automation id is required');
  const hasName = Object.hasOwn(body, 'name');
  const hasEnabled = Object.hasOwn(body, 'enabled');
  const hasTrigger = Object.hasOwn(body, 'trigger');
  if (!hasName && !hasEnabled && !hasTrigger) return refuse('At least one change is required');
  if (hasName && !cleanName(body.name)) return refuse('name cannot be empty');
  if (hasEnabled && typeof body.enabled !== 'boolean') return refuse('enabled must be a boolean');

  /** @type {ReturnType<typeof normalizeTrigger> | null} */
  let requested = null;
  if (hasTrigger) {
    try {
      requested = normalizeTrigger(body.trigger);
    } catch (error) {
      if (error instanceof TriggerError) return refuse(error.message);
      throw error;
    }
  }
  // The row is locked while it is read and written, and only the fields the
  // request names are changed, so a rename can neither undo a switch-off
  // made at the same moment nor move the next run.
  /** @type {any} */
  let automation;
  try {
    automation = await sql.begin(async (tx) => {
      const [existing] = await tx`
        SELECT trigger, enabled, next_run_at AS "nextRunAt", system
        FROM automations WHERE id = ${id} AND user_id = ${userId}
        FOR UPDATE
      `;
      if (!existing) return null;
      if (existing.system) return { managed: true };
      const enabled = hasEnabled ? body.enabled : Boolean(existing.enabled);
      // The next run is worked out afresh only when the schedule changes or
      // the automation is switched back on: from now, never from a time in
      // the past that the next tick would run at once. Any other change
      // leaves it as it is.
      let next = enabled ? existing.nextRunAt : null;
      if (enabled && (requested || !existing.enabled)) {
        // A stored schedule is read again when it is only being switched on,
        // so one this code can no longer read is refused rather than left due.
        next = nextRunAt(requested ?? normalizeTrigger(existing.trigger), now);
      }
      const [updated] = await tx`
        UPDATE automations SET
          name = CASE WHEN ${hasName}::boolean THEN ${cleanName(body.name)} ELSE name END,
          trigger = CASE WHEN ${hasTrigger}::boolean THEN ${sql.json(requested)} ELSE trigger END,
          enabled = ${enabled},
          next_run_at = ${next},
          updated_at = now()
        WHERE id = ${id} AND user_id = ${userId}
        RETURNING id, name, handler, trigger, enabled, next_run_at AS "nextRunAt",
                  created_at AS "createdAt", system
      `;
      return updated;
    });
  } catch (error) {
    if (error instanceof TriggerError) return refuse(error.message);
    throw error;
  }
  if (!automation) return refuse('Automation not found', 404);
  if (automation.managed) return refuse(MANAGED_ELSEWHERE, 409);
  return Response.json({ automation });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {any} body */
export async function deleteAutomation(sql, userId, body) {
  const id = typeof body?.id === 'string' && UUID.test(body.id) ? body.id : null;
  if (!id) return refuse('A valid automation id is required');
  const deleted = await sql`
    DELETE FROM automations WHERE id = ${id} AND user_id = ${userId} AND NOT system RETURNING id
  `;
  if (deleted.length) return new Response(null, { status: 204 });
  const [kept] = await sql`
    SELECT system FROM automations WHERE id = ${id} AND user_id = ${userId}
  `;
  return kept?.system ? refuse(MANAGED_ELSEWHERE, 409) : refuse('Automation not found', 404);
}

/**
 * Runs one automation now, whether or not it is switched on, and answers
 * once it has finished. Its schedule is left as it was.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {import('./runner.js').RunnerEnv} env
 * @param {Date} now
 * @param {import('./runner.js').Report} report
 */
export async function runAutomationNow(sql, userId, body, env, now, report) {
  const id = typeof body?.id === 'string' && UUID.test(body.id) ? body.id : null;
  if (!id) return refuse('A valid automation id is required');
  const [automation] = await sql`
    SELECT a.id, a.name, a.user_id AS "userId", lower(u.email) AS email, a.handler, a.trigger
    FROM automations a JOIN users u ON u.id = a.user_id
    WHERE a.id = ${id} AND a.user_id = ${userId}
  `;
  if (!automation) return refuse('Automation not found', 404);
  const [run] = await sql`
    INSERT INTO automation_runs (automation_id, user_id, trigger)
    VALUES (${id}, ${userId}, 'manual')
    RETURNING id, started_at AS "startedAt"
  `;
  const outcome = await executeRun(
    sql,
    env,
    /** @type {import('./runner.js').RunnableAutomation} */ (/** @type {unknown} */ (automation)),
    String(run.id),
    now,
    report,
  );
  return Response.json({
    run: {
      id: run.id,
      automationId: id,
      automationName: automation.name,
      trigger: 'manual',
      startedAt: run.startedAt,
      ...outcome,
    },
  });
}

/** @param {import('postgres').Sql} sql @param {string} userId */
export async function listRuns(sql, userId) {
  const runs = await sql`
    SELECT r.id, r.automation_id AS "automationId", a.name AS "automationName", r.trigger,
           r.status, r.summary, r.started_at AS "startedAt", r.finished_at AS "finishedAt"
    FROM (
      SELECT recent.*, row_number() OVER (
               PARTITION BY recent.automation_id ORDER BY recent.started_at DESC, recent.id
             ) AS place
      FROM automation_runs recent
      WHERE recent.user_id = ${userId}
    ) r JOIN automations a ON a.id = r.automation_id
    WHERE r.place <= ${MAX_RUNS_PER_AUTOMATION}
    ORDER BY r.started_at DESC, r.id
    LIMIT ${MAX_RUNS_LISTED}
  `;
  return Response.json({ runs }, { headers: { 'Cache-Control': 'no-store' } });
}
