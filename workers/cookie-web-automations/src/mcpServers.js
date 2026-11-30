// The MCP servers Cookie can connect to, by the id the Connections directory
// in Cookie-Web gives each card. A server's address is fixed here; the
// browser names a server and never supplies a URL.

/** @typedef {{id: string, name: string, url: string}} McpServer */

/** @type {Record<string, McpServer>} */
export const MCP_SERVERS = {
  todoist: { id: 'todoist', name: 'Todoist', url: 'https://ai.todoist.net/mcp' },
};

export const COOKIE_CONNECTION = { id: 'cookie', name: 'Cookie' };
