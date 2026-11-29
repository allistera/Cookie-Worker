import { describe, expect, test } from 'vitest';
import { encryptToken } from '../../../shared/token-crypto.js';
import { RunError } from '../src/jobTools.js';
import { loadMcpTools } from '../src/mcpTools.js';
import { createMcpServer, createMockSql, createPublicRequest } from './helpers.js';

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const NOW = new Date('2026-11-29T12:00:00Z');
const row = async () => [
  { credentials: await encryptToken(JSON.stringify({ accessToken: 'access-1' }), KEY) },
];

describe('loadMcpTools', () => {
  test('adds nothing, and asks nothing, for an automation without connections', async () => {
    const sql = createMockSql();
    for (const servers of [[], undefined, 'todoist']) {
      await expect(loadMcpTools(sql, 'user-1', servers, KEY, NOW)).resolves.toEqual({
        tools: [],
        servers: [],
      });
    }
    expect(sql.calls).toHaveLength(0);
  });

  test('names each tool after its server and leaves out names a model cannot call', async () => {
    const { request } = createMcpServer({
      tools: [
        { name: 'find-tasks', description: 'Finds tasks.' },
        { name: 'no schema or description' },
        { name: 'x'.repeat(60) },
      ],
    });

    const { tools, servers } = await loadMcpTools(
      createMockSql([await row()]),
      'user-1',
      ['todoist', 'gone-from-the-directory'],
      KEY,
      NOW,
      request,
    );

    expect(servers).toEqual(['Todoist']);
    expect(
      tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    ).toEqual([
      {
        name: 'todoist__find-tasks',
        description: 'Todoist: Finds tasks.',
        parameters: { type: 'object', properties: {} },
      },
    ]);
    await expect(tools[0].call({})).resolves.toEqual({ text: 'find-tasks ran', isError: false });
  });

  test('fails the run, in words for its summary, when the server is not connected or is down', async () => {
    const missing = await loadMcpTools(createMockSql([[]]), 'user-1', ['todoist'], KEY, NOW).catch(
      (thrown) => thrown,
    );
    expect(missing).toBeInstanceOf(RunError);
    expect(missing.message).toBe('Todoist is not connected. Connect it in Connections.');

    const down = createPublicRequest(() => ({ status: 503, json: {} }));
    const unreachable = await loadMcpTools(
      createMockSql([await row()]),
      'user-1',
      ['todoist'],
      KEY,
      NOW,
      down.request,
    ).catch((thrown) => thrown);
    expect(unreachable).toBeInstanceOf(RunError);
    expect(unreachable.message).toBe("Todoist's MCP server could not be reached. Try again.");
  });
});
