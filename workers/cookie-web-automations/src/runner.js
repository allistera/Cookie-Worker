// Runs automations: the ones whose schedule has come due (the cron tick) and
// one the person asked to run now.
//
// A due automation is claimed in one transaction that moves its next_run_at
// on and writes its run as 'running', then run after that transaction has
// committed. So a scheduled time is run at most once, by whichever tick
// claims it; a run whose invocation died stays 'running' until a later tick
// marks it failed. Automations are claimed one at a time, so one the tick
// never reached keeps its place for the next tick.

import { HANDLERS, RunError } from './handlers.js';
import { nextRunAt, normalizeTrigger } from './schedule.js';
import { syncSystemAutomations } from './systemAutomations.js';

// How many automations one tick runs, oldest due first; the rest wait for
// the next tick.
const MAX_RUNS_PER_TICK = 10;
const MAX_SUMMARY_LENGTH = 500;

/**
 * @typedef {{TASKS: import('./handlers.js').InternalService, OWNER_EMAIL?: string}} RunnerEnv
 * @typedef {{
 *   id: string, userId: string, email: string, handler: string, trigger: unknown,
 * }} RunnableAutomation
 * @typedef {(operation: string, error: unknown, extra?: Record<string, unknown>) => void} Report
 */

/**
 * Runs one claimed automation and settles its run row. A failure of the job
 * becomes the run's outcome; only a failure to write that outcome throws.
 *
 * @param {import('postgres').Sql} sql
 * @param {RunnerEnv} env
 * @param {RunnableAutomation} automation
 * @param {string} runId
 * @param {Date} now
 * @param {Report} report
 * @returns {Promise<{status: 'succeeded' | 'failed', summary: string}>}
 */
export async function executeRun(sql, env, automation, runId, now, report) {
  /** @type {{status: 'succeeded' | 'failed', summary: string}} */
  let outcome;
  try {
    const handler = Object.hasOwn(HANDLERS, automation.handler)
      ? HANDLERS[automation.handler]
      : null;
    if (!handler) throw new RunError('This automation is no longer available.');
    const summary = await handler.run({
      sql,
      tasks: env.TASKS,
      identity: { userId: automation.userId, email: automation.email },
      timeZone: normalizeTrigger(automation.trigger).timeZone,
      now,
    });
    outcome = { status: 'succeeded', summary };
  } catch (error) {
    if (!(error instanceof RunError)) report('run', error, { handler: automation.handler });
    outcome = {
      status: 'failed',
      summary: error instanceof RunError ? error.message : 'The run failed.',
    };
  }
  outcome.summary = outcome.summary.slice(0, MAX_SUMMARY_LENGTH);
  await sql`
    UPDATE automation_runs
    SET status = ${outcome.status}, summary = ${outcome.summary}, finished_at = now()
    WHERE id = ${runId}
  `;
  console.log(
    JSON.stringify({
      event: 'automation_run',
      handler: automation.handler,
      status: outcome.status,
    }),
  );
  return outcome;
}

/**
 * Claims the automation that has been due longest: moves its schedule on and
 * writes its run as 'running', in one transaction. Answers null when nothing
 * is due.
 *
 * @param {import('postgres').Sql} sql
 * @param {Date} now
 * @param {Report} report
 * @returns {Promise<{automation: RunnableAutomation, runId: string} | null>}
 */
async function claimNext(sql, now, report) {
  /** @type {any} */
  const claim = await sql.begin(async (tx) => {
    const [row] = await tx`
      SELECT a.id, a.user_id AS "userId", lower(u.email) AS email, a.handler, a.trigger
      FROM automations a JOIN users u ON u.id = a.user_id
      WHERE a.enabled AND a.next_run_at <= ${now}
      ORDER BY a.next_run_at
      LIMIT 1
      FOR UPDATE OF a SKIP LOCKED
    `;
    if (!row) return null;
    const automation = /** @type {RunnableAutomation} */ (/** @type {unknown} */ (row));
    /** @type {Date | null} */
    let next = null;
    try {
      next = nextRunAt(normalizeTrigger(automation.trigger), now);
    } catch (error) {
      // A stored schedule this code cannot read would otherwise come due
      // on every tick. The run fails and says so.
      report('schedule', error, { handler: automation.handler });
    }
    await tx`
      UPDATE automations
      SET next_run_at = ${next}, enabled = ${next !== null}, updated_at = now()
      WHERE id = ${automation.id}
    `;
    const [run] = await tx`
      INSERT INTO automation_runs (automation_id, user_id, trigger)
      VALUES (${automation.id}, ${automation.userId}, 'schedule')
      RETURNING id
    `;
    return { automation, runId: String(run.id) };
  });
  return claim;
}

/**
 * The cron tick: settles runs that never finished, drops runs older than 30
 * days, brings the system automations in step with their settings, then
 * claims and runs the automations that have come due, one at a time.
 *
 * Each automation is claimed only when its turn comes, so whatever stops the
 * tick early (a failed claim, the invocation ending) leaves the rest due for
 * the next tick with their schedules untouched. A failure to record one
 * run's outcome is reported and does not stop the automations after it; that
 * run stays 'running' until a later tick marks it failed.
 *
 * @param {import('postgres').Sql} sql
 * @param {RunnerEnv} env
 * @param {Date} now
 * @param {Report} report
 * @returns {Promise<number>} How many automations were claimed.
 */
export async function runDueAutomations(sql, env, now, report) {
  await sql`
    UPDATE automation_runs
    SET status = 'failed', summary = 'The run did not finish.', finished_at = now()
    WHERE status = 'running' AND started_at < now() - interval '15 minutes'
  `;
  // An hourly job writes some twenty runs a day; the list shows a handful.
  await sql`DELETE FROM automation_runs WHERE started_at < now() - interval '30 days'`;
  // The jobs Cookie schedules itself, brought in step with their settings
  // before anything is claimed. A failure here must not hold up the
  // automations that are already due.
  try {
    await syncSystemAutomations(sql, env, now);
  } catch (error) {
    report('system_automations', error);
  }
  let claimed = 0;
  while (claimed < MAX_RUNS_PER_TICK) {
    const next = await claimNext(sql, now, report);
    if (!next) break;
    claimed += 1;
    try {
      await executeRun(sql, env, next.automation, next.runId, now, report);
    } catch (error) {
      report('run_outcome', error, { handler: next.automation.handler });
    }
  }
  return claimed;
}
