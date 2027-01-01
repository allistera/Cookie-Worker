// The whole jobs an automation's model can call as one tool each, beside the
// Cookie MCP tools (tools.js). Each is fixed code that makes no model call of its
// own (the AI Today and news picks jobs ask data-enricher for runs that do), so a
// task such as "sync Todoist" costs one tool call rather than a tool call
// per task. A job answers with one sentence saying what it did and throws
// when it could not do its work.

import * as z from 'zod';
import { localDate } from './schedule.js';

/** A run that failed for a reason worth telling the person; the message is shown to them. */
export class RunError extends Error {}

/**
 * @typedef {{
 *   call(
 *     identity: {userId: string, email: string},
 *     call: {method: string, path: string, body?: unknown},
 *   ): Promise<{status: number, body: unknown}>,
 * }} InternalService
 * @typedef {{TASKS: InternalService} & Partial<Record<import('../../../shared/mcpCatalog/api.js').BindingName, InternalService>>} CookieServices
 * @typedef {{
 *   sql: import('postgres').Sql,
 *   services: CookieServices,
 *   identity: {userId: string, email: string},
 *   timeZone: string,
 *   now: Date,
 *   useCookieMcp?: boolean,
 *   dryRun?: boolean,
 *   mcpTools?: import('./mcpTools.js').McpRunTool[],
 *   mcpServers?: string[],
 * }} RunContext
 */

// How many tasks one run moves. Each move is a call to cookie-web-tasks, and
// an invocation has a fixed allowance of those; a longer backlog is finished
// by the following runs.
export const MAX_MOVES_PER_RUN = 100;

/** @param {number} count @param {string} noun */
function counted(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Counts overdue tasks without mutating anything (shared by real runs and dry runs).
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} today
 */
async function readOverdueCounts(sql, userId, today) {
  const [counts] = await sql`
    SELECT count(*) FILTER (WHERE mirrored)::int AS mirrored,
           count(*) FILTER (WHERE NOT mirrored)::int AS own
    FROM (
      SELECT (t.todoist_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM todoist_connections c
                WHERE c.user_id = t.user_id AND c.sync_tasks)) AS mirrored
      FROM task_items t
      WHERE t.user_id = ${userId} AND t.kind = 'task' AND t.completed_at IS NULL
        AND t.due_date < ${today}::date
    ) overdue
  `;
  return {
    mirrored: Number(counts?.mirrored ?? 0),
    waiting: Number(counts?.own ?? 0),
  };
}

/**
 * Dry-run preview for rescheduling overdue tasks: reads the overdue counts
 * without calling the Tasks Worker or modifying any task.
 *
 * @param {RunContext} context
 */
async function previewRescheduleOverdue({ sql, identity, timeZone, now }) {
  const today = localDate(timeZone, now);
  const { mirrored, waiting } = await readOverdueCounts(sql, identity.userId, today);
  const wouldMove = Math.min(waiting, MAX_MOVES_PER_RUN);
  const notes = [];
  if (waiting > wouldMove) {
    notes.push(`${counted(waiting - wouldMove, 'more task')} would move on the next run.`);
  }
  if (mirrored) {
    notes.push(
      `Would leave ${counted(mirrored, 'Todoist task')} as ${mirrored === 1 ? 'it is' : 'they are'}.`,
    );
  }
  const lead = wouldMove
    ? `Would move ${counted(wouldMove, 'overdue task')} to today (${today}).`
    : 'Nothing is overdue, so no tasks would be moved.';
  return {
    summary: [lead, ...notes].join(' '),
    wouldMove,
    remainingAfterBatch: Math.max(0, waiting - wouldMove),
    todoistSkipped: mirrored,
  };
}

/**
 * Moves every open task whose due date has passed to today, in the
 * automation's time zone. Only the date changes: a repeating task keeps its
 * schedule and a timed task keeps its time.
 *
 * Tasks mirrored from Todoist are left alone while that sync is on. Their
 * dates come from Todoist, so a date changed here would be put back by the
 * next sync.
 *
 * @param {RunContext} context
 * @returns {Promise<string>}
 */
async function rescheduleOverdue({ sql, services, identity, timeZone, now }) {
  const today = localDate(timeZone, now);
  // Counted apart from the rows below, so the tasks this run may move are
  // chosen before any limit applies: a long backlog of Todoist mirrors can
  // never crowd them out.
  const { mirrored, waiting } = await readOverdueCounts(sql, identity.userId, today);
  const own = waiting
    ? await sql`
        SELECT t.id, to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate"
        FROM task_items t
        WHERE t.user_id = ${identity.userId} AND t.kind = 'task' AND t.completed_at IS NULL
          AND t.due_date < ${today}::date
          AND NOT (t.todoist_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM todoist_connections c
                WHERE c.user_id = t.user_id AND c.sync_tasks))
        ORDER BY t.due_date, t.position, t.id
        LIMIT ${MAX_MOVES_PER_RUN}
      `
    : [];
  let moved = 0;
  let failed = 0;
  for (const task of own) {
    // ifDueDate and ifOpen carry what this run read to the Tasks Worker,
    // which refuses the move with 409 when the person has since given the
    // task another date or completed it: their newer edit wins.
    const { status } = await services.TASKS.call(identity, {
      method: 'PATCH',
      path: '/task-items',
      body: { id: task.id, dueDate: today, ifDueDate: task.dueDate, ifOpen: true },
    });
    if (status >= 200 && status < 300) moved += 1;
    // 404 and 409: the task was deleted or changed while the run was under
    // way, which is the person's own doing rather than a failure.
    else if (status !== 404 && status !== 409) failed += 1;
  }
  const notes = [];
  if (waiting > own.length) {
    notes.push(`${counted(waiting - own.length, 'more task')} will move on the next run.`);
  }
  if (mirrored) {
    notes.push(
      `Left ${counted(mirrored, 'Todoist task')} as ${mirrored === 1 ? 'it is' : 'they are'}.`,
    );
  }
  if (failed) {
    throw new RunError(
      [`Moved ${counted(moved, 'task')} to today; ${failed} could not be moved.`, ...notes].join(
        ' ',
      ),
    );
  }
  const lead = moved ? `Moved ${counted(moved, 'overdue task')} to today.` : 'Nothing was overdue.';
  return [lead, ...notes].join(' ');
}

/**
 * What another Worker said when it refused, when it said so in words meant
 * for the person.
 *
 * @param {unknown} body
 * @param {string} fallback
 */
function refusal(body, fallback) {
  const error = /** @type {{error?: unknown}} */ (body)?.error;
  return typeof error === 'string' && error ? error : fallback;
}

/**
 * Mirrors the person's Todoist account into Cookie: the same run as Sync now
 * in Settings, through the same route, so it sends Cookie's completions to
 * Todoist first and records the outcome on the connection as well.
 *
 * @param {RunContext} context
 * @returns {Promise<string>}
 */
async function syncTodoist({ services, identity }) {
  const { status, body } = await services.TASKS.call(identity, {
    method: 'POST',
    path: '/tasks/todoist/sync',
  });
  if (status === 404) throw new RunError('Todoist is not connected.');
  // The token was rejected or could not be read (409), Todoist failed or
  // timed out (502), too many runs (429), or the deployment has no key (501):
  // each answers in its own words, which Settings shows too.
  if ([409, 429, 501, 502, 503].includes(status)) {
    throw new RunError(refusal(body, 'The Todoist sync failed.'));
  }
  if (status < 200 || status >= 300) throw new Error(`Todoist sync responded ${status}`);
  const summary = /** @type {any} */ (body)?.todoist?.lastSyncSummary ?? {};
  const parts = [
    `Synced ${counted(Number(summary.tasks ?? 0), 'task')} and ${counted(Number(summary.projects ?? 0), 'project')} from Todoist.`,
  ];
  if (Number(summary.pushed ?? 0) > 0) {
    parts.push(`Sent ${counted(Number(summary.pushed), 'completion')} to Todoist.`);
  }
  return parts.join(' ');
}

/**
 * Rebuilds AI Today for the mailbox owner: the mail triage, and the news
 * round-up when today's has not been built yet. The Tasks Worker passes the
 * request to data-enricher, which does the work.
 *
 * @param {RunContext} context
 * @returns {Promise<string>}
 */
async function refreshAiToday({ services, identity }) {
  const { status, body } = await services.TASKS.call(identity, {
    method: 'POST',
    path: '/tasks/refresh?scheduled=1',
  });
  if (status === 403) throw new RunError('AI Today is limited to the mailbox owner.');
  if ([429, 501, 503].includes(status)) {
    throw new RunError(refusal(body, 'AI Today could not be rebuilt.'));
  }
  if (status === 502) throw new RunError('AI Today could not be rebuilt.');
  if (status < 200 || status >= 300) throw new Error(`AI Today refresh responded ${status}`);
  return 'Rebuilt AI Today.';
}

/** @type {Record<string, string>} */
const PICKS_FAILURES = {
  sources: 'None of the news sources could be read.',
  scoring: 'The stories could not be scored.',
  timeout: 'Picking the news took too long.',
};

/**
 * Picks the day's news for the mailbox owner, shown at the end of The World
 * Today. data-enricher does the work, as for AI Today.
 *
 * @param {RunContext} context
 * @returns {Promise<string>}
 */
async function refreshNewsPicks({ services, identity }) {
  const { status, body } = await services.TASKS.call(identity, {
    method: 'POST',
    path: '/tasks/news-picks/refresh',
  });
  const { stories, failedSources, summariesFailed, reason } = /** @type {any} */ (body) ?? {};
  if (status === 403) throw new RunError('News picks are limited to the mailbox owner.');
  if ([429, 501, 503].includes(status)) {
    throw new RunError(refusal(body, 'The news could not be picked.'));
  }
  if (status === 502) throw new RunError(PICKS_FAILURES[reason] ?? 'The news could not be picked.');
  if (status < 200 || status >= 300) throw new Error(`News picks refresh responded ${status}`);
  const count = Number(stories ?? 0);
  const parts = [
    count > 0
      ? `Picked ${count} ${count === 1 ? 'story' : 'stories'}.`
      : 'No stories were worth picking today.',
  ];
  if (summariesFailed) parts.push('Their summaries could not be written.');
  if (failedSources?.length > 0) parts.push(`Could not read ${failedSources.join(', ')}.`);
  return parts.join(' ');
}

const NO_INPUT = z.object({});

/**
 * @typedef {{
 *   name: string,
 *   description: string,
 *   inputSchema: import('zod').ZodObject<any>,
 *   annotations?: {readOnlyHint?: boolean, destructiveHint?: boolean},
 *   dryRunPreview?: (context: RunContext) => Promise<{summary: string} & Record<string, unknown>>,
 *   run(args: any, api: any, context: RunContext): Promise<Record<string, unknown>>,
 * }} JobTool
 */

/** @param {(context: RunContext) => Promise<string>} job */
function asTool(job) {
  return async (
    /** @type {unknown} */ _args,
    /** @type {unknown} */ _api,
    /** @type {RunContext} */ context,
  ) => ({
    done: await job(context),
  });
}

/** @type {JobTool[]} */
export const JOB_TOOLS = [
  {
    name: 'cookie_reschedule_overdue_tasks',
    description:
      'Moves every open task whose due date has passed to today, in one call. Only the date ' +
      'changes: repeating schedules and times stay. Tasks synced from Todoist are left alone. ' +
      'Prefer this to updating overdue tasks one by one.',
    inputSchema: NO_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: false },
    dryRunPreview: previewRescheduleOverdue,
    run: asTool(rescheduleOverdue),
  },
  {
    name: 'cookie_sync_todoist',
    description:
      'Syncs the owner’s Todoist account with Cookie: sends completions made in Cookie to ' +
      'Todoist, then mirrors Todoist’s projects and tasks into Cookie.',
    inputSchema: NO_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: asTool(syncTodoist),
  },
  {
    name: 'cookie_refresh_ai_today',
    description:
      'Rebuilds AI Today for the mailbox owner: the mail triage, and the news round-up when ' +
      'today’s has not been built yet. Can take a few minutes.',
    inputSchema: NO_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: asTool(refreshAiToday),
  },
  {
    name: 'cookie_refresh_news_picks',
    description:
      'Picks today’s news stories for the mailbox owner, scored against their interests and ' +
      'summarised, and shows them in The World Today. Can take a few minutes.',
    inputSchema: NO_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: asTool(refreshNewsPicks),
  },
];
