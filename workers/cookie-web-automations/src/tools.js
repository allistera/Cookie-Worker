// Runs use Cookie's MCP tool definitions and internal service bindings by
// default, along with the whole jobs of jobTools.js. Unattended runs receive
// the Cookie tools marked non-destructive.
// An automation its owner has given an MCP connection also gets that
// server's tools (mcpTools.js), all of them: what they may do is the
// server's to say.

import * as z from 'zod';
import { createApi } from '../../../shared/mcpCatalog/api.js';
import { toolError } from '../../../shared/mcpCatalog/results.js';
import { COOKIE_TOOLS } from '../../../shared/mcpCatalog/tools/catalog.js';
import { JOB_TOOLS, RunError } from './jobTools.js';

// What one tool result may add to the conversation. A long task list is cut
// here and says so, rather than being sent to the model whole on every step
// that follows.
const MAX_RESULT_LENGTH = 20_000;

/**
 * @typedef {import('./jobTools.js').RunContext} RunContext
 * @typedef {{
 *   tool: string,
 *   arguments: Record<string, unknown>,
 *   preview?: string,
 * }} PlannedAction
 * @typedef {{
 *   name: string,
 *   description: string,
 *   inputSchema: import('zod').ZodObject<any>,
 *   annotations?: {readOnlyHint?: boolean, destructiveHint?: boolean},
 *   dryRunPreview?: (context: RunContext) => Promise<{summary: string} & Record<string, unknown>>,
 *   run(args: any, api: any, context: RunContext): Promise<Record<string, unknown>>,
 * }} Tool
 */

export const COOKIE_RUN_TOOLS = COOKIE_TOOLS.filter(
  (tool) => tool.annotations.destructiveHint === false,
);

/** @type {Tool[]} */
export const TOOLS = [...JOB_TOOLS, ...COOKIE_RUN_TOOLS];

/** @param {boolean} useCookieMcp */
function availableTools(useCookieMcp = true) {
  return useCookieMcp ? TOOLS : JOB_TOOLS;
}

/**
 * The tools as the Responses API takes them: Cookie's own, then those of the
 * MCP servers the automation may use.
 *
 * @param {import('./mcpTools.js').McpRunTool[]} [mcpTools]
 * @param {boolean} [useCookieMcp]
 */
export function toolDefinitions(mcpTools = [], useCookieMcp = true) {
  const own = availableTools(useCookieMcp).map((tool) => {
    const parameters = z.toJSONSchema(tool.inputSchema);
    // The dialect line is no part of what the tool takes.
    delete parameters.$schema;
    return { name: tool.name, description: tool.description, parameters };
  });
  return [...own, ...mcpTools].map(({ name, description, parameters }) => ({
    type: 'function',
    name,
    description,
    parameters,
    strict: false,
  }));
}

/** @param {string} text */
function capped(text) {
  return text.length > MAX_RESULT_LENGTH
    ? `${text.slice(0, MAX_RESULT_LENGTH)}\n[Cut short: the result was longer than a run can read. Ask for less.]`
    : text;
}

/** @param {string} message */
function failedCall(message) {
  return { output: `Error: ${message}`, failed: true };
}

/**
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @param {Record<string, unknown>} [extra]
 * @param {string} [preview]
 * @returns {{output: string, failed: boolean, simulated: true, plannedAction: PlannedAction}}
 */
function simulatedCall(toolName, args, extra = {}, preview) {
  /** @type {PlannedAction} */
  const plannedAction = {
    tool: toolName,
    arguments: args,
    ...(preview ? { preview } : {}),
  };
  return {
    output: capped(
      JSON.stringify({
        dryRun: true,
        simulated: true,
        tool: toolName,
        message: 'Dry run: this action was not executed. No changes were made.',
        arguments: args,
        ...extra,
      }),
    ),
    failed: false,
    simulated: true,
    plannedAction,
  };
}

/**
 * Runs a tool call and returns its outcome and the text to send to the model.
 * During a dry run (`context.dryRun === true`), read-only tools execute
 * normally while any tool that can modify state is simulated without running.
 *
 * @param {{name: string, arguments: string}} call
 * @param {RunContext} context
 * @param {(operation: string, error: unknown, extra?: Record<string, unknown>) => void} report
 * @returns {Promise<{output: string, failed: boolean, simulated?: boolean, plannedAction?: PlannedAction}>}
 */
export async function callTool(call, context, report) {
  const tool = availableTools(context.useCookieMcp).find(
    (candidate) => candidate.name === call.name,
  );
  const mcpTool = tool
    ? undefined
    : context.mcpTools?.find((candidate) => candidate.name === call.name);
  if (!tool && !mcpTool) return failedCall(`there is no tool named ${call.name}.`);
  let input;
  try {
    input = JSON.parse(call.arguments || '{}');
  } catch {
    return failedCall('the arguments were not valid JSON.');
  }
  if (mcpTool) {
    if (context.dryRun && mcpTool.readOnly !== true) {
      const args =
        input && typeof input === 'object' && !Array.isArray(input)
          ? /** @type {Record<string, unknown>} */ (input)
          : {};
      return simulatedCall(mcpTool.name, args);
    }
    // The server checks what its own tool is given, and says what is wrong.
    try {
      const result = await mcpTool.call(input);
      return {
        output: capped(result.isError ? `Error: ${result.text}` : result.text),
        failed: result.isError,
      };
    } catch (error) {
      if (!(error instanceof Error && error.name === 'McpError')) {
        report('mcp_tool', error, { tool: call.name });
      }
      return failedCall(
        error instanceof Error && error.name === 'McpError'
          ? error.message
          : 'the tool could not be reached.',
      );
    }
  }
  if (!tool) return failedCall(`there is no tool named ${call.name}.`);
  const parsed = tool.inputSchema.safeParse(input);
  if (!parsed.success) return failedCall(`invalid input: ${z.prettifyError(parsed.error)}`);
  if (context.dryRun && tool.annotations?.readOnlyHint !== true) {
    const args = /** @type {Record<string, unknown>} */ (parsed.data);
    if (tool.dryRunPreview) {
      try {
        const previewData = await tool.dryRunPreview(context);
        return simulatedCall(tool.name, args, previewData, previewData.summary);
      } catch (error) {
        if (error instanceof RunError) return failedCall(error.message);
        const { content, known } = failureText(error);
        if (!known) report('tool', error, { tool: call.name });
        return failedCall(content);
      }
    }
    return simulatedCall(tool.name, args);
  }
  try {
    const api = createApi(context.services, context.identity);
    return {
      output: capped(JSON.stringify(await tool.run(parsed.data, api, context))),
      failed: false,
    };
  } catch (error) {
    if (error instanceof RunError) return failedCall(error.message);
    const { content, known } = failureText(error);
    if (!known) report('tool', error, { tool: call.name });
    return failedCall(content);
  }
}

/** @param {unknown} error */
function failureText(error) {
  const name = error instanceof Error ? error.name : '';
  return {
    content: toolError(error).content[0].text,
    known: name === 'ApiError' || name === 'ToolInputError',
  };
}
