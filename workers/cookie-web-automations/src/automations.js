// The Automations app's API: the person's automations, and what they did.
// An automation is a name, an AI Task (`instruction`), a cron schedule
// (`trigger`), the built-in Cookie connection (`useCookieMcp`) and the other
// MCP connections it may use (`mcpServers`, server ids from mcpServers.js).
//
//   GET    /automations        the caller's automations
//   POST   /automations        { name, instruction, trigger, useCookieMcp?, mcpServers? }
//   PATCH  /automations        { id, name?, instruction?, enabled?, trigger?,
//                                useCookieMcp?, mcpServers? }
//   DELETE /automations        { id }
//   POST   /automations/run    { id } — run it now and answer with the run
//   POST   /automations/dry-run { id } | { name?, instruction, trigger, useCookieMcp?, mcpServers? }
//                              — preview what it would do without changing anything
//   GET    /automation-runs    the caller's latest runs, newest first
//   GET    /automation-runs?automationId=…   recent runs (with details/logs) for one automation
//   GET    /automation-runs?id=…   the output, inputs, model and tool log of one owned run
//
// A system automation (systemAutomations.js) is changed like any other, but
// Cookie sets it up itself, so deleting one is refused: it is switched off
// instead.

import { isCustomServerId, MCP_SERVERS } from './mcpServers.js';
import { executeDryRun, executeRun } from './runner.js';
import {
  isChainTrigger,
  isEventTrigger,
  MAX_CHAIN_DEPTH,
  nextRunAt,
  normalizeTrigger,
  TriggerError,
} from './schedule.js';
import { syncSystemAutomations } from './systemAutomations.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_NAME_LENGTH = 120;
const MAX_INSTRUCTION_LENGTH = 2000;
// Every run is a model call, and a tick runs ten: this keeps one account
// from filling every tick.
const MAX_AUTOMATIONS = 20;
const MAX_RUNS_LISTED = 30;
// An hourly job would otherwise fill the whole list within a day and push
// every other automation's runs out of it.
const MAX_RUNS_PER_AUTOMATION = 5;
const MAX_SETTINGS_RUNS = 10;
const KEPT_BY_COOKIE = 'Cookie sets this automation up itself. Switch it off instead.';

/** @param {string} message @param {number} [status] */
function refuse(message, status = 400) {
  return Response.json({ error: message }, { status });
}

/** @param {unknown} value */
function cleanName(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_NAME_LENGTH) : '';
}

/**
 * The AI Task from a request body: null when it is missing, empty or too
 * long to keep whole.
 *
 * @param {unknown} value
 */
function cleanInstruction(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text.length <= MAX_INSTRUCTION_LENGTH ? text : null;
}

const INSTRUCTION_RULE = `instruction must be 1 to ${MAX_INSTRUCTION_LENGTH} characters`;

/**
 * The MCP connections a request gives an automation: built-in directory ids or
 * custom server ids (`mcp_<hex>`), each once. Null when it is anything else.
 *
 * @param {unknown} value
 * @returns {string[] | null}
 */
function cleanMcpServers(value) {
  if (!Array.isArray(value)) return null;
  const known = value.every(
    (id) => typeof id === 'string' && (Object.hasOwn(MCP_SERVERS, id) || isCustomServerId(id)),
  );
  return known ? [...new Set(/** @type {string[]} */ (value))] : null;
}

/**
 * Ensures any custom server ids referenced by an automation actually belong to
 * `userId`. Avoids querying the database when only built-in servers are named.
 *
 * @param {import('postgres').Sql | import('postgres').TransactionSql} sql
 * @param {string} userId
 * @param {string[]} mcpServers
 * @returns {Promise<boolean>}
 */
async function verifyCustomMcpServers(sql, userId, mcpServers) {
  const customIds = mcpServers.filter(isCustomServerId);
  if (!customIds.length) return true;
  const rows = await sql`
    SELECT id FROM custom_mcp_servers
    WHERE user_id = ${userId} AND id = ANY(${customIds})
  `;
  return rows.length === customIds.length;
}

const MCP_SERVERS_RULE = 'mcpServers must be a list of servers from Connections';
const COOKIE_MCP_RULE = 'useCookieMcp must be a boolean';

/** @param {import('postgres').TransactionSql} tx @param {string} id @param {string} userId @param {Date | null} cursor */
async function setEventCursor(tx, id, userId, cursor) {
  await tx`
    UPDATE automations SET event_cursor_at = ${cursor}
    WHERE id = ${id} AND user_id = ${userId}
  `;
}

/**
 * Verifies that a chained automation's source belongs to the same user, does
 * not create a cycle (including self-chaining), and stays within MAX_CHAIN_DEPTH.
 *
 * @param {import('postgres').TransactionSql} tx
 * @param {string} userId
 * @param {string | null} selfId
 * @param {string} sourceAutomationId
 */
async function validateChainTarget(tx, userId, selfId, sourceAutomationId) {
  if (selfId && sourceAutomationId === selfId) {
    throw new TriggerError('An automation cannot trigger itself');
  }
  const rows = await tx`
    SELECT id, trigger FROM automations WHERE user_id = ${userId}
  `;
  /** @type {Map<string, any>} */
  const byId = new Map(rows.map((row) => [String(row.id), row.trigger]));
  if (!byId.has(sourceAutomationId)) {
    throw new TriggerError('The selected automation could not be found');
  }
  // Walk upstream from sourceAutomationId to detect loops and excess depth.
  const visited = new Set(selfId ? [selfId] : []);
  /** @type {string | null} */
  let current = sourceAutomationId;
  let upstreamDepth = 0;
  while (current) {
    if (visited.has(current)) {
      throw new TriggerError('That would create a loop between automations');
    }
    visited.add(current);
    upstreamDepth += 1;
    if (upstreamDepth > MAX_CHAIN_DEPTH) {
      throw new TriggerError(`Automations can be chained at most ${MAX_CHAIN_DEPTH} steps deep`);
    }
    const trigger = byId.get(current);
    current =
      isChainTrigger(trigger) && typeof trigger.sourceAutomationId === 'string'
        ? trigger.sourceAutomationId
        : null;
  }
  // Also ensure existing downstream chains from selfId won't push total depth over the limit.
  if (selfId) {
    /** @param {string} id @param {number} depth @returns {number} */
    const maxDownstream = (id, depth) => {
      if (depth > MAX_CHAIN_DEPTH) return depth;
      let deepest = depth;
      for (const [candidateId, trigger] of byId.entries()) {
        if (isChainTrigger(trigger) && trigger.sourceAutomationId === id) {
          deepest = Math.max(deepest, maxDownstream(candidateId, depth + 1));
        }
      }
      return deepest;
    };
    const downstreamDepth = maxDownstream(selfId, 0);
    if (upstreamDepth + downstreamDepth > MAX_CHAIN_DEPTH) {
      throw new TriggerError(`Automations can be chained at most ${MAX_CHAIN_DEPTH} steps deep`);
    }
  }
}

/** @param {import('postgres').TransactionSql} tx @param {string} id @param {string} userId @param {boolean} enabled */
async function setCookieAccess(tx, id, userId, enabled) {
  await tx`
    UPDATE automations SET use_cookie_mcp = ${enabled}
    WHERE id = ${id} AND user_id = ${userId}
  `;
}

/**
 * A row as the API answers it: its schedule as the cron trigger it is,
 * whichever shape it was stored in.
 *
 * @param {any} row
 */
function present(row) {
  try {
    return { ...row, trigger: normalizeTrigger(row.trigger) };
  } catch {
    return row;
  }
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {{OWNER_EMAIL?: string}} env
 * @param {Date} now
 * @param {import('./runner.js').Report} report
 */
export async function listAutomations(sql, userId, env, now, report) {
  // The automations Cookie sets up itself are seen to first, so one for a
  // Todoist account connected a moment ago is listed. The list is still
  // worth answering when that upkeep fails; the next tick tries again.
  try {
    await syncSystemAutomations(sql, env, now, userId);
  } catch (error) {
    report('system_automations', error);
  }
  const automations = await sql`
    SELECT id, name, handler, instruction, trigger, enabled, next_run_at AS "nextRunAt",
           created_at AS "createdAt", system,
           mcp_servers AS "mcpServers",
           COALESCE((to_jsonb(automations)->>'use_cookie_mcp')::boolean, true) AS "useCookieMcp"
    FROM automations
    WHERE user_id = ${userId}
    ORDER BY system, created_at, id
  `;
  return Response.json(
    { automations: automations.map(present) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {Date} now
 */
export async function createAutomation(sql, userId, body, now) {
  const name = cleanName(body.name);
  if (!name) return refuse('name cannot be empty');
  const instruction = cleanInstruction(body.instruction);
  if (!instruction) return refuse(INSTRUCTION_RULE);
  const mcpServers = Object.hasOwn(body, 'mcpServers') ? cleanMcpServers(body.mcpServers) : [];
  if (!mcpServers) return refuse(MCP_SERVERS_RULE);
  if (!(await verifyCustomMcpServers(sql, userId, mcpServers))) return refuse(MCP_SERVERS_RULE);
  if (Object.hasOwn(body, 'useCookieMcp') && typeof body.useCookieMcp !== 'boolean') {
    return refuse(COOKIE_MCP_RULE);
  }
  let trigger;
  try {
    trigger = normalizeTrigger(body.trigger);
  } catch (error) {
    if (error instanceof TriggerError) return refuse(error.message);
    throw error;
  }
  // The count and the insert are one decision, so they run under a lock on
  // the account: two saves at once cannot both see room for the last one.
  // (Seeds 1 and 2 of this per-user lock belong to cookie-web-tasks.)
  /** @type {any} */
  let automation;
  try {
    automation = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 3))`;
      if (isChainTrigger(trigger)) {
        await validateChainTarget(tx, userId, null, trigger.sourceAutomationId);
      }
      const [{ count }] = await tx`
    SELECT count(*)::int AS count FROM automations WHERE user_id = ${userId} AND NOT system
  `;
      if (count >= MAX_AUTOMATIONS) return null;
      const isEvent = isEventTrigger(trigger);
      const isEmailEvent = isEvent && trigger.event === 'email_received';
      const [created] = await tx`
    INSERT INTO automations (user_id, name, handler, instruction, trigger, next_run_at,
                             mcp_servers)
    VALUES (${userId}, ${name}, 'agent', ${instruction}, ${sql.json(trigger)},
            ${isEvent ? null : nextRunAt(trigger, now)}, ${sql.json(mcpServers)})
    RETURNING id, name, handler, instruction, trigger, enabled, next_run_at AS "nextRunAt",
         created_at AS "createdAt", system,
         mcp_servers AS "mcpServers",
         COALESCE((to_jsonb(automations)->>'use_cookie_mcp')::boolean, true) AS "useCookieMcp"
  `;
      if (isEmailEvent) await setEventCursor(tx, String(created.id), userId, now);
      if (body.useCookieMcp === false) {
        await setCookieAccess(tx, String(created.id), userId, false);
        return { ...created, useCookieMcp: false };
      }
      return created;
    });
  } catch (error) {
    if (error instanceof TriggerError) return refuse(error.message);
    throw error;
  }
  if (!automation) return refuse(`An account can have ${MAX_AUTOMATIONS} automations`, 409);
  return Response.json({ automation: present(automation) }, { status: 201 });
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
  const hasInstruction = Object.hasOwn(body, 'instruction');
  const hasMcpServers = Object.hasOwn(body, 'mcpServers');
  const hasUseCookieMcp = Object.hasOwn(body, 'useCookieMcp');
  if (
    !hasName &&
    !hasEnabled &&
    !hasTrigger &&
    !hasInstruction &&
    !hasMcpServers &&
    !hasUseCookieMcp
  ) {
    return refuse('At least one change is required');
  }
  const mcpServers = hasMcpServers ? cleanMcpServers(body.mcpServers) : null;
  if (hasMcpServers && !mcpServers) return refuse(MCP_SERVERS_RULE);
  if (hasMcpServers && mcpServers && !(await verifyCustomMcpServers(sql, userId, mcpServers))) {
    return refuse(MCP_SERVERS_RULE);
  }
  if (hasName && !cleanName(body.name)) return refuse('name cannot be empty');
  const instruction = hasInstruction ? cleanInstruction(body.instruction) : null;
  if (hasInstruction && !instruction) return refuse(INSTRUCTION_RULE);
  if (hasEnabled && typeof body.enabled !== 'boolean') return refuse('enabled must be a boolean');
  if (hasUseCookieMcp && typeof body.useCookieMcp !== 'boolean') return refuse(COOKIE_MCP_RULE);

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
  // made at the same moment nor move the next run. The automations Cookie
  // sets up itself are changed here like any other.
  /** @type {any} */
  let automation;
  try {
    automation = await sql.begin(async (tx) => {
      const [existing] = await tx`
        SELECT trigger, enabled, next_run_at AS "nextRunAt"
        FROM automations WHERE id = ${id} AND user_id = ${userId}
        FOR UPDATE
      `;
      if (!existing) return null;
      if (requested && isChainTrigger(requested)) {
        await validateChainTarget(tx, userId, id, requested.sourceAutomationId);
      }
      const enabled = hasEnabled ? body.enabled : Boolean(existing.enabled);
      const wasEmailEvent =
        isEventTrigger(existing.trigger) && existing.trigger.event === 'email_received';
      const effectiveTrigger = requested ?? existing.trigger;
      const effectiveIsEvent = isEventTrigger(effectiveTrigger);
      const effectiveIsEmailEvent = effectiveIsEvent && effectiveTrigger.event === 'email_received';
      // The next run is worked out afresh only when the schedule changes or
      // the automation is switched back on: from now, never from a time in
      // the past that the next tick would run at once. Event triggers keep
      // next_run_at NULL and email triggers advance event_cursor_at to now on
      // trigger change or re-enable so they never backfill old mail.
      let next = enabled && !effectiveIsEvent ? existing.nextRunAt : null;
      if (enabled && !effectiveIsEvent && (requested || !existing.enabled)) {
        next = nextRunAt(requested ?? normalizeTrigger(existing.trigger), now);
      }
      if (hasUseCookieMcp) await setCookieAccess(tx, id, userId, body.useCookieMcp);
      if (effectiveIsEmailEvent && (requested || !existing.enabled || !wasEmailEvent)) {
        await setEventCursor(tx, id, userId, now);
      } else if (!effectiveIsEmailEvent && wasEmailEvent) {
        await setEventCursor(tx, id, userId, null);
      }
      const [updated] = await tx`
        UPDATE automations SET
          name = CASE WHEN ${hasName}::boolean THEN ${cleanName(body.name)} ELSE name END,
          instruction = CASE WHEN ${hasInstruction}::boolean THEN ${instruction ?? ''}
                             ELSE instruction END,
          trigger = CASE WHEN ${hasTrigger}::boolean THEN ${sql.json(requested)} ELSE trigger END,
          enabled = ${enabled},
          next_run_at = ${next},
          mcp_servers = CASE WHEN ${hasMcpServers}::boolean THEN ${sql.json(mcpServers ?? [])}
                             ELSE mcp_servers END,
          updated_at = now()
        WHERE id = ${id} AND user_id = ${userId}
        RETURNING id, name, handler, instruction, trigger, enabled, next_run_at AS "nextRunAt",
           created_at AS "createdAt", system,
           mcp_servers AS "mcpServers",
           COALESCE((to_jsonb(automations)->>'use_cookie_mcp')::boolean, true) AS "useCookieMcp"
      `;
      return updated;
    });
  } catch (error) {
    if (error instanceof TriggerError) return refuse(error.message);
    throw error;
  }
  if (!automation) return refuse('Automation not found', 404);
  return Response.json({ automation: present(automation) });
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
  return kept?.system ? refuse(KEPT_BY_COOKIE, 409) : refuse('Automation not found', 404);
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
  const { automation, run } = await sql.begin(async (tx) => {
    const [automation] = await tx`
    SELECT a.id, a.name, a.user_id AS "userId", lower(u.email) AS email, a.handler,
           a.instruction, a.trigger, a.mcp_servers AS "mcpServers",
           COALESCE((to_jsonb(a)->>'use_cookie_mcp')::boolean, true) AS "useCookieMcp"
    FROM automations a JOIN users u ON u.id = a.user_id
    WHERE a.id = ${id} AND a.user_id = ${userId} FOR UPDATE OF a
  `;
    if (!automation) return { automation, run: null };
    const [run] = await tx`
    INSERT INTO automation_runs (automation_id, user_id, trigger)
    SELECT ${id}, ${userId}, 'manual'
    WHERE NOT EXISTS (
      SELECT 1 FROM automation_runs WHERE automation_id = ${id} AND status = 'running'
    )
    RETURNING id, started_at AS "startedAt"
  `;
    return { automation, run };
  });
  if (!automation) return refuse('Automation not found', 404);
  if (!run) return refuse('This automation is already running', 409);
  const outcome = await executeRun(
    sql,
    env,
    /** @type {import('./runner.js').RunnableAutomation} */ (
      /** @type {unknown} */ ({ ...automation, runTrigger: 'manual' })
    ),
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

/**
 * Previews what an automation (either a saved one by `id`, or an unsaved draft
 * payload from the Create/Settings form) would do without modifying any data
 * or recording a run row.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {import('./runner.js').RunnerEnv} env
 * @param {Date} now
 * @param {import('./runner.js').Report} report
 */
export async function dryRunAutomation(sql, userId, body, env, now, report) {
  /** @type {import('./runner.js').RunnableAutomation & {name: string}} */
  let automation;
  /** @type {string | null} */
  let automationId = null;

  if (Object.hasOwn(body, 'id') && body.id !== null && body.id !== undefined && body.id !== '') {
    const id = typeof body.id === 'string' && UUID.test(body.id) ? body.id : null;
    if (!id) return refuse('A valid automation id is required');
    const [row] = await sql`
      SELECT a.id, a.name, a.user_id AS "userId", lower(u.email) AS email, a.handler,
             a.instruction, a.trigger, a.mcp_servers AS "mcpServers",
             COALESCE((to_jsonb(a)->>'use_cookie_mcp')::boolean, true) AS "useCookieMcp"
      FROM automations a JOIN users u ON u.id = a.user_id
      WHERE a.id = ${id} AND a.user_id = ${userId}
    `;
    if (!row) return refuse('Automation not found', 404);
    automationId = id;
    automation = /** @type {any} */ (row);
  } else {
    const instruction = cleanInstruction(body.instruction);
    if (!instruction) return refuse(INSTRUCTION_RULE);
    const mcpServers = Object.hasOwn(body, 'mcpServers') ? cleanMcpServers(body.mcpServers) : [];
    if (!mcpServers) return refuse(MCP_SERVERS_RULE);
    if (!(await verifyCustomMcpServers(sql, userId, mcpServers))) return refuse(MCP_SERVERS_RULE);
    if (Object.hasOwn(body, 'useCookieMcp') && typeof body.useCookieMcp !== 'boolean') {
      return refuse(COOKIE_MCP_RULE);
    }
    let trigger;
    try {
      trigger = normalizeTrigger(body.trigger);
    } catch (error) {
      if (error instanceof TriggerError) return refuse(error.message);
      throw error;
    }
    const [user] = await sql`
      SELECT lower(email) AS email FROM users WHERE id = ${userId}
    `;
    if (!user) return refuse('User not found', 404);
    automation = {
      id: 'draft',
      name: cleanName(body.name) || 'Draft automation',
      userId,
      email: String(user.email),
      handler: 'agent',
      instruction,
      trigger,
      mcpServers,
      useCookieMcp: body.useCookieMcp ?? true,
    };
  }

  const startedAt = now.toISOString();
  const outcome = await executeDryRun(sql, env, automation, now, report);
  return Response.json(
    {
      run: {
        dryRun: true,
        automationId,
        automationName: automation.name,
        trigger: 'dry_run',
        startedAt,
        ...outcome,
      },
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

/** @param {import('postgres').Sql} sql @param {string} userId */
export async function listRuns(sql, userId) {
  const runs = await sql`
    SELECT r.id, r.automation_id AS "automationId", a.name AS "automationName", r.trigger,
           r.status, r.summary, r.started_at AS "startedAt", r.finished_at AS "finishedAt",
           r.model
    FROM (
      SELECT recent.id, recent.automation_id, recent.trigger, recent.status, recent.summary,
             recent.started_at, recent.finished_at,
             to_jsonb(recent)->'details'->>'model' AS model,
             row_number() OVER (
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

/**
 * Lists recent runs for a single owned automation, including full run details
 * (model, inputs, output, and tool logs) for the automation's settings view.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {string} automationId
 */
export async function listAutomationRuns(sql, userId, automationId) {
  if (!UUID.test(automationId)) return refuse('A valid automation id is required');
  const runs = await sql`
    SELECT r.id, r.automation_id AS "automationId", a.name AS "automationName", r.trigger,
           r.status, r.summary, r.started_at AS "startedAt", r.finished_at AS "finishedAt",
           to_jsonb(r)->'details'->>'model' AS model,
           to_jsonb(r)->'details' AS details
    FROM automation_runs r
    JOIN automations a ON a.id = r.automation_id
    WHERE r.automation_id = ${automationId} AND r.user_id = ${userId}
    ORDER BY r.started_at DESC, r.id
    LIMIT ${MAX_SETTINGS_RUNS}
  `;
  return Response.json({ runs }, { headers: { 'Cache-Control': 'no-store' } });
}

/** @param {import('postgres').Sql} sql @param {string} userId @param {string} id */
export async function getRun(sql, userId, id) {
  if (!UUID.test(id)) return refuse('A valid run id is required');
  // The JSON lookup also works on databases awaiting migration 0125.
  const [run] = await sql`
    SELECT r.trigger, r.status, r.summary, r.finished_at AS "finishedAt",
           to_jsonb(r)->'details'->>'model' AS model,
           to_jsonb(r)->'details' AS details
    FROM automation_runs r
    WHERE r.id = ${id} AND r.user_id = ${userId}
  `;
  return run
    ? Response.json({ run }, { headers: { 'Cache-Control': 'no-store' } })
    : refuse('Run not found', 404);
}
