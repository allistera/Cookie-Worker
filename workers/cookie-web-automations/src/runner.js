// Runs automations: the ones whose schedule has come due (the cron tick) and
// one the person asked to run now. A run hands the automation's AI Task to a
// model with Cookie's built-in tools (agent.js) and the tools of the MCP
// connections its owner gave it (mcpTools.js).
//
// A due automation is claimed in one transaction that moves its next_run_at
// on and writes its run as 'running', then run after that transaction has
// committed. So a scheduled time is run at most once, by whichever tick
// claims it; a run whose invocation died stays 'running' until a later tick
// marks it failed. Automations are claimed one at a time, so one the tick
// never reached keeps its place for the next tick.

import { configureOpenAi } from '../../../shared/openai.js';
import { resolveModel, runAgent } from './agent.js';
import {
  chainEventData,
  claimChainedRuns,
  claimNextEventRun,
  emailEventData,
  findSampleChainRun,
  findSampleEventEmail,
  listChainedAutomations,
  pruneOldEvents,
} from './eventTriggers.js';
import { RunError } from './jobTools.js';
import { MCP_SERVERS } from './mcpServers.js';
import { loadMcpTools } from './mcpTools.js';
import {
  isChainTrigger,
  isEventTrigger,
  MAX_CHAIN_DEPTH,
  nextRunAt,
  normalizeTrigger,
} from './schedule.js';
import { syncSystemAutomations } from './systemAutomations.js';

// How many automations one tick runs, oldest due first; the rest wait for
// the next tick.
const MAX_RUNS_PER_TICK = 10;
// How many overdue workflow runs one tick asks after, oldest first; the rest
// wait for the next tick.
const MAX_UNFINISHED_CHECKS = 20;
const MAX_SUMMARY_LENGTH = 500;
const MAX_OUTPUT_LENGTH = 8000;
const MAX_INPUT_INSTRUCTION_LENGTH = 4000;

/**
 * @typedef {import('./jobTools.js').CookieServices & {
 *   OWNER_EMAIL?: string,
 *   OPENAI_API_KEY?: string,
 *   OPENAI_AUTOMATION_MODEL?: string,
 *   CLOUDFLARE_ACCOUNT_ID?: string,
 *   AI_GATEWAY_ID?: string,
 *   MCP_TOKEN_ENCRYPTION_KEY?: string,
 *   AUTOMATION_WORKFLOW?: {
 *     create(options: {id?: string, params?: unknown}): Promise<unknown>,
 *     get(id: string): Promise<{status(): Promise<{status: string}>}>,
 *   },
 *   fetchImpl?: typeof fetch,
 *   publicRequest?: import('./mcpClient.js').PublicRequest,
 * }} RunnerEnv
 * @typedef {{
 *   id: string, name?: string, userId: string, email: string, dueAt?: Date | string, handler: string, instruction: string,
 *   trigger: unknown, runTrigger?: 'schedule' | 'manual' | 'event' | 'dry_run',
 *   triggerInput?: Record<string, unknown>, eventData?: Record<string, unknown>,
 *   mcpServers?: unknown, useCookieMcp?: boolean,
 * }} RunnableAutomation
 * @typedef {{
 *   instruction: string,
 *   trigger: 'schedule' | 'manual' | 'event' | 'dry_run',
 *   timeZone?: string,
 *   connections: string[],
 *   event?: Record<string, unknown>,
 * }} RunInputs
 * @typedef {(operation: string, error: unknown, extra?: Record<string, unknown>) => void} Report
 */

/**
 * Builds the sanitized run inputs persisted alongside a run's outcome so the
 * activity view can show what went into the run.
 *
 * @param {Pick<RunnableAutomation, 'instruction' | 'mcpServers' | 'useCookieMcp' | 'runTrigger' | 'triggerInput'>} automation
 * @param {{
 *   trigger?: 'schedule' | 'manual' | 'event' | 'dry_run',
 *   timeZone?: string,
 *   instruction?: string,
 *   event?: Record<string, unknown> | null,
 *   serverNames?: string[],
 * }} [options]
 * @returns {RunInputs}
 */
export function buildRunInputs(automation, options = {}) {
  const rawInstruction = String(options.instruction ?? automation.instruction ?? '')
    .replaceAll('\0', '')
    .trim()
    .toWellFormed();
  const instruction =
    rawInstruction.length > MAX_INPUT_INSTRUCTION_LENGTH
      ? `${rawInstruction.slice(0, MAX_INPUT_INSTRUCTION_LENGTH).toWellFormed()}\n\n[Input truncated.]`
      : rawInstruction;
  const serverIds = Array.isArray(automation.mcpServers) ? automation.mcpServers : [];
  /** @type {string[]} */
  const connections = [];
  if (automation.useCookieMcp !== false) connections.push('Cookie');
  if (Array.isArray(options.serverNames) && options.serverNames.length) {
    connections.push(...options.serverNames);
  } else {
    for (const id of serverIds) {
      if (typeof id !== 'string') continue;
      const server = /** @type {Record<string, {name?: string}>} */ (MCP_SERVERS)[id];
      connections.push(server?.name ?? id);
    }
  }
  const event = options.event ?? automation.triggerInput;
  return {
    instruction,
    trigger: options.trigger ?? automation.runTrigger ?? 'schedule',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    connections,
    ...(event ? { event } : {}),
  };
}

/**
 * Sanitizes summary and output strings the same way persisted runs do.
 *
 * @param {string} summary
 * @param {string} output
 */
function formatOutcomeText(summary, output) {
  const cleanSummary = summary.replaceAll('\0', '').slice(0, MAX_SUMMARY_LENGTH).toWellFormed();
  let cleanOutput = output.replaceAll('\0', '').toWellFormed();
  if (cleanOutput.length > MAX_OUTPUT_LENGTH) {
    cleanOutput = `${cleanOutput.slice(0, MAX_OUTPUT_LENGTH).toWellFormed()}\n\n[Output truncated.]`;
  }
  return { cleanSummary, cleanOutput };
}

/**
 * Truncates and persists one automation run's outcome.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} runId
 * @param {{status: 'succeeded' | 'failed', summary: string}} outcome
 * @param {string} output
 * @param {import('./agent.js').ToolLog[]} logs
 * @param {number} startedAt
 * @param {string} handler
 * @param {{model?: string, inputs?: RunInputs}} [meta]
 * @returns {Promise<{status: 'succeeded' | 'failed', summary: string, model?: string}>}
 */
export async function settleRun(sql, runId, outcome, output, logs, startedAt, handler, meta = {}) {
  const { cleanSummary, cleanOutput } = formatOutcomeText(outcome.summary, output);
  const details = {
    output: cleanOutput,
    logs,
    ...(meta.model ? { model: meta.model } : {}),
    ...(meta.inputs ? { inputs: meta.inputs } : {}),
  };
  await sql`
    UPDATE automation_runs
    SET status = ${outcome.status}, summary = ${cleanSummary}, finished_at = now(),
        details = ${sql.json(/** @type {import('postgres').JSONValue} */ (/** @type {unknown} */ (details)))}
    WHERE id = ${runId}
  `;
  console.log(
    JSON.stringify({
      event: 'automation_run',
      durationMs: Date.now() - startedAt,
      handler,
      status: outcome.status,
      ...(meta.model ? { model: meta.model } : {}),
    }),
  );
  return {
    status: outcome.status,
    summary: cleanSummary,
    ...(meta.model ? { model: meta.model } : {}),
  };
}

/**
 * Builds a JSON-serializable payload for Cloudflare Workflows.
 *
 * @param {RunnableAutomation} automation
 * @param {string} runId
 * @param {Date} now
 * @param {number} [chainDepth]
 */
function workflowParams(automation, runId, now, chainDepth = 0) {
  return {
    runId,
    scheduledAt: now.toISOString(),
    ...(chainDepth > 0 ? { chainDepth } : {}),
    automation: {
      id: automation.id,
      ...(automation.name ? { name: automation.name } : {}),
      userId: automation.userId,
      email: automation.email,
      handler: automation.handler,
      instruction: automation.instruction,
      trigger: automation.trigger,
      ...(automation.runTrigger ? { runTrigger: automation.runTrigger } : {}),
      ...(automation.triggerInput ? { triggerInput: automation.triggerInput } : {}),
      ...(automation.eventData ? { eventData: automation.eventData } : {}),
      mcpServers: automation.mcpServers,
      useCookieMcp: automation.useCookieMcp,
      ...(automation.dueAt
        ? {
            dueAt:
              automation.dueAt instanceof Date
                ? automation.dueAt.toISOString()
                : String(automation.dueAt),
          }
        : {}),
    },
  };
}

/**
 * Claims and dispatches any enabled automations chained after a succeeded run.
 * Uses Cloudflare Workflows when bound so chained runs execute durably in the
 * background; otherwise executes inline (up to MAX_CHAIN_DEPTH).
 *
 * @param {import('postgres').Sql} sql
 * @param {RunnerEnv} env
 * @param {RunnableAutomation} parent
 * @param {string} parentRunId
 * @param {{status: 'succeeded' | 'failed', summary: string}} outcome
 * @param {string} output
 * @param {Date} now
 * @param {Report} report
 * @param {number} [chainDepth]
 * @returns {Promise<number>}
 */
export async function dispatchChainedRuns(
  sql,
  env,
  parent,
  parentRunId,
  outcome,
  output,
  now,
  report,
  chainDepth = 0,
) {
  if (outcome.status !== 'succeeded' || chainDepth >= MAX_CHAIN_DEPTH || !parent.id) {
    return 0;
  }
  const claimed = await claimChainedRuns(sql, parent, parentRunId, outcome, output);
  if (!claimed.length) return 0;

  for (const { automation: child, runId: childRunId } of claimed) {
    if (env.AUTOMATION_WORKFLOW) {
      try {
        await env.AUTOMATION_WORKFLOW.create({
          id: childRunId,
          params: workflowParams(child, childRunId, now, chainDepth + 1),
        });
        console.log(
          JSON.stringify({
            event: 'automation_chain_dispatched',
            parentId: parent.id,
            childId: child.id,
            runId: childRunId,
            chainDepth: chainDepth + 1,
          }),
        );
      } catch (error) {
        report('workflow_start', error, { handler: child.handler });
        await settleRun(
          sql,
          childRunId,
          { status: 'failed', summary: 'The run could not be started.' },
          '',
          [],
          Date.now(),
          child.handler,
        ).catch((settleError) => report('run_outcome', settleError, { handler: child.handler }));
      }
      continue;
    }
    await executeRun(sql, env, child, childRunId, now, report, chainDepth + 1).catch((error) =>
      report('run_outcome', error, { handler: child.handler }),
    );
  }
  return claimed.length;
}

/**
 * Runs one claimed automation and settles its run row. A failure of the run,
 * or the model's own word that the task was not done, becomes the run's
 * outcome; only a failure to write that outcome throws.
 *
 * @param {import('postgres').Sql} sql
 * @param {RunnerEnv} env
 * @param {RunnableAutomation} automation
 * @param {string} runId
 * @param {Date} now
 * @param {Report} report
 * @param {number} [chainDepth]
 * @returns {Promise<{status: 'succeeded' | 'failed', summary: string, model?: string}>}
 */
export async function executeRun(sql, env, automation, runId, now, report, chainDepth = 0) {
  /** @type {{status: 'succeeded' | 'failed', summary: string}} */
  let outcome;
  const started = Date.now();
  let output = '';
  let usedModel = resolveModel(env.OPENAI_AUTOMATION_MODEL);
  /** @type {string | undefined} */
  let timeZone;
  /** @type {string[]} */
  let serverNames = [];
  /** @type {import('./agent.js').ToolLog[]} */
  const logs = [];
  try {
    const instruction = String(automation.instruction ?? '').trim();
    if (!instruction)
      throw new RunError('This automation has no AI Task. Add one in its settings.');
    const apiKey = String(env.OPENAI_API_KEY ?? '').trim();
    if (!apiKey) throw new Error('OPENAI_API_KEY is not set');
    configureOpenAi(env);
    try {
      ({ timeZone } = normalizeTrigger(automation.trigger));
    } catch {
      // The claim has already reported it and switched the automation off.
      throw new RunError('Its schedule could not be read. Set it again in its settings.');
    }
    // The MCP connections its owner gave it, opened before the model is
    // asked anything: a run that cannot reach one fails saying which.
    const mcp = await loadMcpTools(
      sql,
      automation.userId,
      automation.mcpServers,
      env.MCP_TOKEN_ENCRYPTION_KEY,
      now,
      env.publicRequest,
    );
    serverNames = mcp.servers;
    const answer = await runAgent({
      instruction,
      eventData: automation.eventData,
      context: {
        sql,
        services: env,
        identity: { userId: automation.userId, email: automation.email },
        timeZone,
        now,
        useCookieMcp: automation.useCookieMcp,
        mcpTools: mcp.tools,
        mcpServers: mcp.servers,
      },
      apiKey,
      model: env.OPENAI_AUTOMATION_MODEL,
      report,
      fetchImpl: env.fetchImpl,
      logTool: (entry) => logs.push(entry),
    });
    usedModel = answer.model;
    outcome = { status: answer.succeeded ? 'succeeded' : 'failed', summary: answer.summary };
    output = answer.output;
  } catch (error) {
    if (!(error instanceof RunError)) report('run', error, { handler: automation.handler });
    outcome = {
      status: 'failed',
      summary: error instanceof RunError ? error.message : 'The run failed.',
    };
  }
  const runInputs = buildRunInputs(automation, { timeZone, serverNames });
  const settled = await settleRun(sql, runId, outcome, output, logs, started, automation.handler, {
    model: usedModel,
    inputs: runInputs,
  });
  if (settled.status === 'succeeded') {
    await dispatchChainedRuns(
      sql,
      env,
      automation,
      runId,
      settled,
      output,
      now,
      report,
      chainDepth,
    ).catch((error) => report('chain_dispatch', error, { handler: automation.handler }));
  }
  return settled;
}

/**
 * Simulates one automation run without writing to the database or executing
 * any mutating tools. Read-only tools still read the owner's real data so the
 * preview reflects what would actually happen.
 *
 * @param {import('postgres').Sql} sql
 * @param {RunnerEnv} env
 * @param {RunnableAutomation} automation
 * @param {Date} now
 * @param {Report} report
 * @returns {Promise<{
 *   status: 'succeeded' | 'failed',
 *   summary: string,
 *   finishedAt: string,
 *   model: string,
 *   details: {
 *     output: string,
 *     logs: import('./agent.js').ToolLog[],
 *     plannedActions: import('./tools.js').PlannedAction[],
 *     model: string,
 *     inputs: RunInputs,
 *     sampleEvent?: {messageId: string, from: string, subject: string, receivedAt: string} | null,
 *     sampleChainRun?: {automationName: string, summary: string, finishedAt: string} | null,
 *     chainedAutomations?: {id: string, name: string}[],
 *   },
 * }>}
 */
export async function executeDryRun(sql, env, automation, now, report) {
  /** @type {{status: 'succeeded' | 'failed', summary: string}} */
  let outcome;
  const started = Date.now();
  let output = '';
  let usedModel = resolveModel(env.OPENAI_AUTOMATION_MODEL);
  const instruction = String(automation.instruction ?? '').trim();
  /** @type {string | undefined} */
  let timeZone;
  /** @type {string[]} */
  let serverNames = [];
  /** @type {import('./agent.js').ToolLog[]} */
  const logs = [];
  /** @type {import('./tools.js').PlannedAction[]} */
  const plannedActions = [];
  /** @type {Record<string, unknown> | undefined} */
  let eventData;
  /** @type {{messageId: string, from: string, subject: string, receivedAt: string} | null | undefined} */
  let sampleEvent;
  /** @type {{automationName: string, summary: string, finishedAt: string} | null | undefined} */
  let sampleChainRun;
  /** @type {{id: string, name: string}[]} */
  let chainedAutomations = [];

  try {
    if (!instruction) {
      throw new RunError('This automation has no AI Task. Add one in its settings.');
    }
    const apiKey = String(env.OPENAI_API_KEY ?? '').trim();
    if (!apiKey) throw new Error('OPENAI_API_KEY is not set');
    configureOpenAi(env);
    let normalized;
    try {
      normalized = normalizeTrigger(automation.trigger);
      timeZone = normalized.timeZone;
    } catch {
      throw new RunError('Its schedule could not be read. Set it again in its settings.');
    }

    if (isChainTrigger(normalized)) {
      const source = await findSampleChainRun(
        sql,
        automation.userId,
        normalized.sourceAutomationId,
      );
      if (!source) {
        throw new RunError('The automation that triggers this one could not be found.');
      }
      if (source.lastRun) {
        sampleChainRun = {
          automationName: source.automationName,
          summary: source.lastRun.summary,
          finishedAt: source.lastRun.finishedAt,
        };
        eventData = chainEventData({
          automationName: source.automationName,
          summary: source.lastRun.summary,
          output: source.lastRun.output,
        });
      } else {
        sampleChainRun = {
          automationName: source.automationName,
          summary: '',
          finishedAt: '',
        };
        eventData = chainEventData({
          automationName: source.automationName,
          summary: 'No previous successful run yet (dry-run preview).',
          output: '',
        });
      }
    } else if (isEventTrigger(normalized)) {
      const sample = await findSampleEventEmail(sql, automation.userId, normalized, now);
      if (!sample) {
        const inputs = buildRunInputs(automation, {
          trigger: 'dry_run',
          timeZone,
          instruction,
        });
        return {
          status: 'succeeded',
          summary: 'No recent emails match this trigger filter, so nothing would run.',
          finishedAt: new Date().toISOString(),
          model: usedModel,
          details: {
            output: '',
            logs: [],
            plannedActions: [],
            model: usedModel,
            inputs,
            sampleEvent: null,
          },
        };
      }
      const sender = [sample.fromName?.trim(), sample.fromAddress ? `<${sample.fromAddress}>` : '']
        .filter(Boolean)
        .join(' ');
      sampleEvent = {
        messageId: sample.id,
        from: sender || '(unknown sender)',
        subject: sample.subject?.trim() || '(no subject)',
        receivedAt: sample.receivedAt ? new Date(sample.receivedAt).toISOString() : '',
      };
      eventData = emailEventData(sample);
    }

    const mcp = await loadMcpTools(
      sql,
      automation.userId,
      automation.mcpServers,
      env.MCP_TOKEN_ENCRYPTION_KEY,
      now,
      env.publicRequest,
    );
    serverNames = mcp.servers;
    const answer = await runAgent({
      instruction,
      eventData,
      context: {
        sql,
        services: env,
        identity: { userId: automation.userId, email: automation.email },
        timeZone: normalized.timeZone,
        now,
        useCookieMcp: automation.useCookieMcp,
        dryRun: true,
        mcpTools: mcp.tools,
        mcpServers: mcp.servers,
      },
      apiKey,
      model: env.OPENAI_AUTOMATION_MODEL,
      report,
      fetchImpl: env.fetchImpl,
      logTool: (entry) => logs.push(entry),
      onPlannedAction: (action) => plannedActions.push(action),
    });
    usedModel = answer.model;
    outcome = { status: answer.succeeded ? 'succeeded' : 'failed', summary: answer.summary };
    output = answer.output;
    if (outcome.status === 'succeeded' && automation.id && automation.id !== 'draft') {
      const next = await listChainedAutomations(sql, automation.userId, automation.id);
      chainedAutomations = next.map((row) => ({
        id: String(row.id),
        name: String(row.name ?? ''),
      }));
    }
  } catch (error) {
    if (!(error instanceof RunError)) report('dry_run', error, { handler: automation.handler });
    outcome = {
      status: 'failed',
      summary: error instanceof RunError ? error.message : 'The dry run failed.',
    };
  }

  const { cleanSummary, cleanOutput } = formatOutcomeText(outcome.summary, output);
  const dryRunEvent = sampleEvent
    ? { type: 'email_received', ...sampleEvent }
    : sampleChainRun
      ? { type: 'automation_succeeded', ...sampleChainRun }
      : undefined;
  const inputs = buildRunInputs(automation, {
    trigger: 'dry_run',
    timeZone,
    instruction,
    event: dryRunEvent,
    serverNames,
  });
  console.log(
    JSON.stringify({
      event: 'automation_dry_run',
      durationMs: Date.now() - started,
      handler: automation.handler,
      status: outcome.status,
      model: usedModel,
      plannedActions: plannedActions.length,
    }),
  );
  return {
    status: outcome.status,
    summary: cleanSummary,
    finishedAt: new Date().toISOString(),
    model: usedModel,
    details: {
      output: cleanOutput,
      logs,
      plannedActions,
      model: usedModel,
      inputs,
      ...(sampleEvent !== undefined ? { sampleEvent } : {}),
      ...(sampleChainRun !== undefined ? { sampleChainRun } : {}),
      ...(chainedAutomations.length ? { chainedAutomations } : {}),
    },
  };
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
      SELECT a.id, a.name, a.user_id AS "userId", lower(u.email) AS email, a.handler, a.instruction,
             a.next_run_at AS "dueAt", a.trigger, a.mcp_servers AS "mcpServers",
             COALESCE((to_jsonb(a)->>'use_cookie_mcp')::boolean, true) AS "useCookieMcp"
      FROM automations a JOIN users u ON u.id = a.user_id
      WHERE a.enabled AND a.next_run_at <= ${now}
      AND NOT EXISTS (
          SELECT 1 FROM automation_runs r WHERE r.automation_id = a.id AND r.status = 'running'
        )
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
 * Whether the workflow behind a run has ended, or never existed. A status that
 * cannot be read says neither, so that run is looked at again next tick.
 *
 * @param {NonNullable<RunnerEnv['AUTOMATION_WORKFLOW']>} workflow
 * @param {string} runId
 * @param {Report} report
 */
async function workflowEnded(workflow, runId, report) {
  try {
    const { status } = await (await workflow.get(runId)).status();
    return ['errored', 'terminated', 'complete'].includes(status);
  } catch (error) {
    if (/not_found|does not exist/i.test(String(/** @type {any} */ (error)?.message))) return true;
    report('workflow_status', error);
    return false;
  }
}

/**
 * Marks runs that never finished as failed. A run inside this Worker cannot
 * outlive its invocation, so 15 minutes settles it. A workflow can rightly
 * take longer (its model turns and tool calls each have minutes, with
 * retries), and failing it early would let a second copy start beside it.
 *
 * @param {import('postgres').Sql} sql
 * @param {RunnerEnv} env
 * @param {Report} report
 */
async function failUnfinishedRuns(sql, env, report) {
  const workflow = env.AUTOMATION_WORKFLOW;
  if (!workflow) {
    await sql`
      UPDATE automation_runs
      SET status = 'failed', summary = 'The run did not finish.', finished_at = now()
      WHERE status = 'running' AND started_at < now() - interval '15 minutes'
    `;
    return;
  }
  const rows = await sql`
    SELECT id FROM automation_runs
    WHERE status = 'running' AND started_at < now() - interval '15 minutes'
    ORDER BY started_at ASC
    LIMIT ${MAX_UNFINISHED_CHECKS}
  `;
  const ended = await Promise.all(rows.map(({ id }) => workflowEnded(workflow, id, report)));
  const ids = rows.filter((_row, index) => ended[index]).map(({ id }) => id);
  if (!ids.length) return;
  await sql`
    UPDATE automation_runs
    SET status = 'failed', summary = 'The run did not finish.', finished_at = now()
    WHERE id = ANY(${ids}::uuid[]) AND status = 'running'
  `;
}

/**
 * The cron tick: settles runs that never finished, drops runs older than 30
 * days, sees that the system automations exist, then
 * claims due automations as execution slots become available.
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
 * @param {1 | 2} [concurrency] Maximum simultaneous runs in this invocation.
 * @returns {Promise<number>} How many automations were claimed.
 */
export async function runDueAutomations(sql, env, now, report, concurrency = 1) {
  await failUnfinishedRuns(sql, env, report);
  // An hourly job writes some twenty runs a day; the list shows a handful.
  await sql`DELETE FROM automation_runs WHERE started_at < now() - interval '30 days'`;
  await pruneOldEvents(sql).catch((error) => report('event_prune', error));
  // The jobs Cookie sets up itself, added or removed before anything is
  // claimed. A failure here must not hold up the automations already due.
  try {
    await syncSystemAutomations(sql, env, now);
  } catch (error) {
    report('system_automations', error);
  }
  let claimed = 0;
  let noMoreSchedule = false;
  /** @type {Set<Promise<void>>} */
  const active = new Set();
  try {
    while (claimed < MAX_RUNS_PER_TICK) {
      if (active.size >= concurrency) await Promise.race(active);
      let next = noMoreSchedule ? null : await claimNext(sql, now, report);
      if (!next) {
        noMoreSchedule = true;
        next = await claimNextEventRun(sql, now, report);
      }
      if (!next) break;
      claimed += 1;
      const { automation, runId } = next;
      if (automation.dueAt) {
        console.log(
          JSON.stringify({
            event: 'automation_claim',
            queueAgeMs: Math.max(0, Date.now() - new Date(automation.dueAt).getTime()),
            concurrentRuns: active.size + 1,
          }),
        );
      }
      if (env.AUTOMATION_WORKFLOW) {
        try {
          await env.AUTOMATION_WORKFLOW.create({
            id: runId,
            params: workflowParams(automation, runId, now),
          });
          console.log(
            JSON.stringify({
              event: 'automation_workflow_started',
              handler: automation.handler,
              runId,
            }),
          );
        } catch (error) {
          report('workflow_start', error, { handler: automation.handler });
          await settleRun(
            sql,
            runId,
            { status: 'failed', summary: 'The run could not be started.' },
            '',
            [],
            Date.now(),
            automation.handler,
          ).catch((settleError) =>
            report('run_outcome', settleError, { handler: automation.handler }),
          );
        }
        continue;
      }
      const work = executeRun(sql, env, automation, runId, now, report)
        .then(() => undefined)
        .catch((error) => report('run_outcome', error, { handler: automation.handler }))
        .finally(() => {
          active.delete(work);
        });
      active.add(work);
    }
  } finally {
    // The scheduled handler closes the SQL client as soon as this resolves.
    await Promise.all(active);
  }
  return claimed;
}
