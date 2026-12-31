// The tools of the MCP servers an automation may use, as a run's model is
// given them beside Cookie's own (tools.js). Each is named
// `<server>__<tool>`, so two servers' tools cannot be mistaken for one
// another or for Cookie's.

import { RunError } from './jobTools.js';
import { ConnectionError, openConnection, resolveServer } from './mcpConnections.js';

// How many tools the servers may add to one run. Every tool is described to
// the model on every step, so this bounds what a connection adds to a run's
// cost; a server offering more has the rest left out.
const MAX_MCP_TOOLS = 80;
// What the Responses API takes as a function name.
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_DESCRIPTION_LENGTH = 1000;

/**
 * @typedef {{
 *   name: string,
 *   description: string,
 *   parameters: Record<string, unknown>,
 *   readOnly?: boolean,
 *   call(args: unknown): Promise<{text: string, isError: boolean}>,
 * }} McpRunTool
 */

/**
 * The one of `serverIds` that a tool the model called belongs to, or null for
 * Cookie's own tools and for a server the automation may not use. A call needs
 * no other server, so one that is down cannot fail another's tools.
 *
 * @param {unknown} toolName
 * @param {unknown} serverIds
 * @returns {string | null}
 */
export function mcpServerOf(toolName, serverIds) {
  const name = String(toolName ?? '');
  const id = name.slice(0, Math.max(name.indexOf('__'), 0));
  return id && Array.isArray(serverIds) && serverIds.includes(id) ? id : null;
}

/**
 * Opens the person's connection to each server and lists its tools. Throws
 * RunError, with words for the run's summary, when a server the automation
 * names is not connected or cannot be reached: a task that counts on those
 * tools is not carried out without them.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {unknown} serverIds
 * @param {string | undefined} key
 * @param {Date} now
 * @param {import('./mcpClient.js').PublicRequest} [request]
 * @returns {Promise<{tools: McpRunTool[], servers: string[]}>}
 */
export async function loadMcpTools(sql, userId, serverIds, key, now, request) {
  /** @type {McpRunTool[]} */
  const tools = [];
  /** @type {string[]} */
  const servers = [];
  for (const id of Array.isArray(serverIds) ? serverIds : []) {
    const server = await resolveServer(sql, userId, id);
    // A server that has left the directory or been removed is no longer usable.
    if (!server) continue;
    let session;
    let offered;
    try {
      const [row] =
        server.authMode === 'none'
          ? [null]
          : await sql`
              SELECT credentials FROM mcp_connections
              WHERE user_id = ${userId} AND server = ${server.id}
            `;
      session = await openConnection(sql, userId, server, row?.credentials, key, now, request);
      offered = await session.tools();
    } catch (error) {
      throw new RunError(
        error instanceof ConnectionError
          ? error.message
          : `${server.name}'s tools could not be listed.`,
      );
    }
    const open = session;
    servers.push(server.name);
    for (const tool of offered) {
      const name = `${server.id}__${tool.name}`;
      if (!TOOL_NAME.test(name) || tools.length >= MAX_MCP_TOOLS) continue;
      const schema = tool.inputSchema;
      tools.push({
        name,
        description: `${server.name}: ${String(tool.description ?? tool.title ?? tool.name)}`.slice(
          0,
          MAX_DESCRIPTION_LENGTH,
        ),
        parameters:
          schema && typeof schema === 'object' && !Array.isArray(schema)
            ? schema
            : { type: 'object', properties: {} },
        readOnly: tool.annotations?.readOnlyHint === true,
        call: (args) => open.call(tool.name, args),
      });
    }
  }
  return { tools, servers };
}
