// Durable execution for scheduled automation runs via Cloudflare Workflows.
// Each OpenAI model turn and each tool call runs as its own checkpointed
// `step.do()` so a transient outage or Worker restart resumes from the last
// completed step instead of restarting the run or re-running earlier tools.
//
// Hyperdrive connections are opened and closed strictly inside each step:
// a database socket cannot survive across Workflow hibernation/replay.

import { WorkflowEntrypoint } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { createSql, endSql } from '../../../shared/db.js';
import { configureOpenAi } from '../../../shared/openai.js';
import { resolveSecrets } from '../../../shared/secrets.js';
import { isInterrupted, resolveModel, runAgent } from './agent.js';
import { RunError } from './jobTools.js';
import { loadMcpTools } from './mcpTools.js';
import { buildRunInputs, dispatchChainedRuns, settleRun } from './runner.js';
import { normalizeTrigger } from './schedule.js';
import { captureHandledException } from './sentry.js';
import { callTool, toolDefinitions } from './tools.js';

const MODEL_STEP_RETRY = /** @type {const} */ ({
  retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' },
  timeout: '90 seconds',
});

// Tool calls are not guaranteed idempotent (creating tasks, events, or acting
// on connected MCP servers), so avoid automatic duplicate execution on crash.
// Workflows refuses `retries` without a `delay`, even with no retries to space.
const TOOL_STEP_RETRY = /** @type {const} */ ({
  retries: { limit: 0, delay: '1 second' },
  timeout: '3 minutes',
});

const DB_STEP_RETRY = /** @type {const} */ ({
  retries: { limit: 2, delay: '2 seconds', backoff: 'exponential' },
  timeout: '30 seconds',
});

/**
 * Runs one claimed scheduled automation inside a Cloudflare Workflow context.
 * Exported directly so unit tests can drive it with a stubbed `step`.
 *
 * @param {any} payload
 * @param {any} env
 * @param {{do: (name: string, config: any, callback: () => Promise<any>) => Promise<any>}} step
 * @param {{createSql?: typeof createSql, endSql?: typeof endSql}} [deps]
 */
export async function executeWorkflowRun(payload, env, step, deps = {}) {
  const openSql = deps.createSql ?? createSql;
  const closeSql = deps.endSql ?? endSql;
  const { automation, runId, scheduledAt } = payload;
  const chainDepth = Number(payload?.chainDepth ?? 0) || 0;
  const now = new Date(scheduledAt);
  const started = Date.now();
  /** @type {import('./agent.js').ToolLog[]} */
  const logs = [];
  /** @type {import('./runner.js').Report} */
  const report = (operation, error, extra = {}) =>
    captureHandledException(operation, error, env, extra);

  /** @type {{status: 'succeeded' | 'failed', summary: string}} */
  let outcome;
  let output = '';
  let usedModel = resolveModel(env.OPENAI_AUTOMATION_MODEL);
  /** @type {string | undefined} */
  let timeZone;
  /** @type {string[]} */
  let serverNames = [];

  try {
    configureOpenAi(env);
    const prepared = await step.do('prepare', DB_STEP_RETRY, async () => {
      const instruction = String(automation?.instruction ?? '').trim();
      if (!instruction) {
        return {
          ok: /** @type {const} */ (false),
          summary: 'This automation has no AI Task. Add one in its settings.',
        };
      }
      if (!String(env.OPENAI_API_KEY ?? '').trim()) {
        return { ok: /** @type {const} */ (false), summary: 'The run failed.', configError: true };
      }
      let timeZone;
      try {
        ({ timeZone } = normalizeTrigger(automation.trigger));
      } catch {
        return {
          ok: /** @type {const} */ (false),
          summary: 'Its schedule could not be read. Set it again in its settings.',
        };
      }
      const sql = openSql(env.HYPERDRIVE.connectionString);
      try {
        const mcp = await loadMcpTools(
          sql,
          automation.userId,
          automation.mcpServers,
          env.MCP_TOKEN_ENCRYPTION_KEY,
          now,
          env.publicRequest,
        );
        return {
          ok: /** @type {const} */ (true),
          instruction,
          timeZone,
          servers: mcp.servers,
          tools: toolDefinitions(mcp.tools, automation.useCookieMcp),
        };
      } catch (error) {
        if (error instanceof RunError) {
          return { ok: /** @type {const} */ (false), summary: error.message };
        }
        throw error;
      } finally {
        await closeSql(sql);
      }
    });

    if (!prepared.ok) {
      if (prepared.configError) {
        report('workflow_run', new Error('OPENAI_API_KEY is not set'), {
          handler: automation?.handler,
        });
      }
      outcome = { status: 'failed', summary: prepared.summary };
    } else {
      timeZone = prepared.timeZone;
      serverNames = prepared.servers;
      const answer = await runAgent({
        instruction: prepared.instruction,
        eventData: automation.eventData,
        context: {
          sql: /** @type {any} */ (null),
          services: env,
          identity: { userId: automation.userId, email: automation.email },
          timeZone: prepared.timeZone,
          now,
          useCookieMcp: automation.useCookieMcp,
          mcpTools: [],
          mcpServers: prepared.servers,
        },
        apiKey: String(env.OPENAI_API_KEY ?? '').trim(),
        model: env.OPENAI_AUTOMATION_MODEL,
        report,
        fetchImpl: env.fetchImpl,
        toolDefinitionsOverride: prepared.tools,
        logTool: (entry) => logs.push(entry),
        callModel: (stepIndex, request) =>
          step.do(`model-step-${stepIndex}`, MODEL_STEP_RETRY, async () => {
            configureOpenAi(env);
            try {
              return await request();
            } catch (error) {
              if (!isInterrupted(error)) {
                throw new NonRetryableError(
                  error instanceof Error ? error.message : 'Model request failed',
                );
              }
              throw error;
            }
          }),
        executeTool: (stepIndex, callIndex, call) =>
          step.do(`tool-${stepIndex}-${callIndex}-${call.name}`, TOOL_STEP_RETRY, async () => {
            const sql = openSql(env.HYPERDRIVE.connectionString);
            try {
              const needsExternalMcp = String(call?.name ?? '').includes('__');
              const mcp = needsExternalMcp
                ? await loadMcpTools(
                    sql,
                    automation.userId,
                    automation.mcpServers,
                    env.MCP_TOKEN_ENCRYPTION_KEY,
                    now,
                    env.publicRequest,
                  )
                : { tools: [], servers: prepared.servers };
              return await callTool(
                call,
                {
                  sql,
                  services: env,
                  identity: { userId: automation.userId, email: automation.email },
                  timeZone: prepared.timeZone,
                  now,
                  useCookieMcp: automation.useCookieMcp,
                  mcpTools: mcp.tools,
                  mcpServers: mcp.servers,
                },
                report,
              );
            } catch (error) {
              if (error instanceof RunError) {
                return { output: `Error: ${error.message}`, failed: true };
              }
              throw error;
            } finally {
              await closeSql(sql);
            }
          }),
      });
      usedModel = answer.model;
      outcome = { status: answer.succeeded ? 'succeeded' : 'failed', summary: answer.summary };
      output = answer.output;
    }
  } catch (error) {
    if (!(error instanceof RunError)) {
      report('workflow_run', error, { handler: automation?.handler });
    }
    outcome = {
      status: 'failed',
      summary: error instanceof RunError ? error.message : 'The run failed.',
    };
  }

  const runInputs = buildRunInputs(automation ?? { instruction: '' }, { timeZone, serverNames });

  return step.do('record-outcome', DB_STEP_RETRY, async () => {
    const sql = openSql(env.HYPERDRIVE.connectionString);
    try {
      const settled = await settleRun(
        sql,
        runId,
        outcome,
        output,
        logs,
        started,
        automation?.handler ?? '',
        { model: usedModel, inputs: runInputs },
      );
      if (settled.status === 'succeeded' && automation?.id) {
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
        ).catch((error) => report('chain_dispatch', error, { handler: automation?.handler }));
      }
      return settled;
    } finally {
      await closeSql(sql);
    }
  });
}

export class AutomationRunWorkflow extends WorkflowEntrypoint {
  /**
   * @param {import('cloudflare:workers').WorkflowEvent<any>} event
   * @param {import('cloudflare:workers').WorkflowStep} step
   */
  async run(event, step) {
    return executeWorkflowRun(event.payload, await resolveSecrets(this.env), step);
  }
}
