// The tools an automation's model can call: cookie-mcp's task tools, so an
// automation reads and changes tasks exactly as an MCP client does, and the
// whole jobs of jobTools.js. Tools that delete are left out: a run has
// nobody watching it, and nothing an automation is for needs them.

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

/** The tools as the Responses API takes them. */
export function toolDefinitions() {
  return TOOLS.map((tool) => {
    const parameters = z.toJSONSchema(tool.inputSchema);
    // The dialect line is no part of what the tool takes.
    delete parameters.$schema;
    return {
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters,
      strict: false,
    };
  });
}

/**
 * Runs one tool call the model asked for and answers with the text the model
 * is given back. A call that fails answers with why, so the model can say so
 * or try another way; only a failure nobody expected is reported.
 *
 * @param {{name: string, arguments: string}} call
 * @param {RunContext} context
 * @param {(operation: string, error: unknown, extra?: Record<string, unknown>) => void} report
 * @returns {Promise<string>}
 */
export async function callTool(call, context, report) {
  const tool = TOOLS.find((candidate) => candidate.name === call.name);
  if (!tool) return `Error: there is no tool named ${call.name}.`;
  let input;
  try {
    input = JSON.parse(call.arguments || '{}');
  } catch {
    return 'Error: the arguments were not valid JSON.';
  }
  const parsed = tool.inputSchema.safeParse(input);
  if (!parsed.success) return `Error: invalid input: ${z.prettifyError(parsed.error)}`;
  try {
    const api = createApi({ TASKS: context.tasks }, context.identity);
    const text = JSON.stringify(await tool.run(parsed.data, api, context));
    return text.length > MAX_RESULT_LENGTH
      ? `${text.slice(0, MAX_RESULT_LENGTH)}\n[Cut short: the result was longer than a run can read. Ask for less.]`
      : text;
  } catch (error) {
    if (error instanceof RunError) return `Error: ${error.message}`;
    const { content, known } = failureText(error);
    if (!known) report('tool', error, { tool: call.name });
    return `Error: ${content}`;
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
