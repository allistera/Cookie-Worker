// The tools an automation's model can call: cookie-mcp's task tools, so an
// automation reads and changes tasks exactly as an MCP client does, and the
// whole jobs of jobTools.js. Cookie's own tools that delete are left out: a
// run has nobody watching it, and nothing an automation is for needs them.
// An automation its owner has given an MCP connection also gets that
// server's tools (mcpTools.js), all of them: what they may do is the
// server's to say.

import * as z from 'zod';
import { createApi } from '../../cookie-mcp/src/api.js';
import { toolError } from '../../cookie-mcp/src/results.js';
import { tools as taskTools } from '../../cookie-mcp/src/tools/tasks.js';
import { JOB_TOOLS, RunError } from './jobTools.js';

// What one tool result may add to the conversation. A long task list is cut
// here and says so, rather than being sent to the model whole on every step
// that follows.
const MAX_RESULT_LENGTH = 20_000;

/**
 * @typedef {import('./jobTools.js').RunContext} RunContext
 * @typedef {{
 *   name: string, description: string, inputSchema: import('zod').ZodObject<any>,
 *   run(args: any, api: any, context: RunContext): Promise<Record<string, unknown>>,
 * }} Tool
 */

// The one task tool that asks another Worker (the search index), which a
// run has no binding to. Listing tasks covers what an automation needs.
const NEEDS_SEARCH = 'cookie_search_tasks';

/** @type {Tool[]} */
export const TOOLS = [
  ...JOB_TOOLS,
  ...taskTools.filter((tool) => !tool.annotations.destructiveHint && tool.name !== NEEDS_SEARCH),
];

/**
 * The tools as the Responses API takes them: Cookie's own, then those of the
 * MCP servers the automation may use.
 *
 * @param {import('./mcpTools.js').McpRunTool[]} [mcpTools]
 */
export function toolDefinitions(mcpTools = []) {
  const own = TOOLS.map((tool) => {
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
 * Runs a tool call and returns its outcome and the text to send to the model.
 *
 * @param {{name: string, arguments: string}} call
 * @param {RunContext} context
 * @param {(operation: string, error: unknown, extra?: Record<string, unknown>) => void} report
 * @returns {Promise<{output: string, failed: boolean}>}
 */
export async function callTool(call, context, report) {
  const tool = TOOLS.find((candidate) => candidate.name === call.name);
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
  try {
    const api = createApi({ TASKS: context.tasks }, context.identity);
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
