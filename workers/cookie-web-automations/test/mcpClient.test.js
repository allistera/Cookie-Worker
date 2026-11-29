import { describe, expect, test } from 'vitest';
import { listTools, McpError, responseJson } from '../src/mcpClient.js';
import { createMcpServer, createPublicRequest, MCP_URL } from './helpers.js';

describe('responseJson', () => {
  const response = (/** @type {string} */ type, /** @type {string} */ text) => ({
    headers: new Headers({ 'content-type': type }),
    body: new TextEncoder().encode(text),
  });

  test('reads a JSON answer, and nothing from one that is not JSON', () => {
    expect(responseJson(response('application/json', '{"id":1}'))).toEqual({ id: 1 });
    expect(responseJson(response('application/json', '<html>'))).toBeNull();
    expect(responseJson({ headers: new Headers(), body: null })).toBeNull();
  });

  test('picks the message with the wanted id out of an event stream', () => {
    const stream =
      'event: message\ndata: {"method":"notifications/progress"}\n\n' +
      'event: message\r\ndata: {"id":2,"result":{"ok":true}}\r\n\r\n';
    expect(responseJson(response('text/event-stream', stream), 2)).toEqual({
      id: 2,
      result: { ok: true },
    });
    expect(responseJson(response('text/event-stream', stream), 3)).toBeNull();
  });
});

describe('listTools', () => {
  test('starts a session with the token and lists the tools as the directory shows them', async () => {
    const { request, requests } = createMcpServer({
      tools: [
        { name: 'find-tasks', description: ' Finds tasks. ', annotations: { readOnlyHint: true } },
        { name: 'add-tasks', title: 'Add tasks', description: 'x'.repeat(700) },
        { description: 'No name, so it is left out.' },
      ],
    });

    const tools = await listTools(MCP_URL, { token: 'access-1', request });

    expect(tools).toEqual([
      { name: 'find-tasks', title: '', description: 'Finds tasks.', readOnly: true },
      { name: 'add-tasks', title: 'Add tasks', description: 'x'.repeat(600), readOnly: false },
    ]);
    expect(requests.map((sent) => sent.body.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
    ]);
    expect(requests[2].headers).toMatchObject({
      Authorization: 'Bearer access-1',
      'Mcp-Session-Id': 'session-1',
      'MCP-Protocol-Version': '2025-06-18',
    });
  });

  test('follows the cursor to the next page', async () => {
    const { request, requests } = createPublicRequest(({ body }) => {
      if (body.method === 'initialize') return { json: { id: body.id, result: {} } };
      if (body.method !== 'tools/list') return { status: 202 };
      return body.params.cursor
        ? { json: { id: body.id, result: { tools: [{ name: 'second' }] } } }
        : { json: { id: body.id, result: { tools: [{ name: 'first' }], nextCursor: 'next' } } };
    });

    const tools = await listTools(MCP_URL, { request });

    expect(tools.map((tool) => tool.name)).toEqual(['first', 'second']);
    expect(requests[3].body.params).toEqual({ cursor: 'next' });
    expect(requests[0].headers).not.toHaveProperty('Authorization');
  });

  test('reports the status of a server that turns the session away', async () => {
    const { request } = createMcpServer();
    const error = await listTools(MCP_URL, { token: 'wrong', request }).catch((thrown) => thrown);
    expect(error).toBeInstanceOf(McpError);
    expect(error.status).toBe(401);
  });

  test('refuses an answer that lists no tools', async () => {
    const { request } = createPublicRequest(({ body }) =>
      body.method === 'initialize'
        ? { json: { id: body.id, result: {} } }
        : { json: { id: body.id, error: { code: -32601, message: 'Method not found' } } },
    );
    await expect(listTools(MCP_URL, { request })).rejects.toThrow('did not list its tools');
  });
});
