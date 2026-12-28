import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../test/database/index.js';
import { insertUser } from '../../test/database/fixtures.js';
import { createAutomation } from '../../workers/cookie-web-automations/src/automations.js';
import {
  createCustomServer,
  deleteCustomServer,
  getConnection,
  listConnections,
  saveToken,
} from '../../workers/cookie-web-automations/src/mcpConnections.js';
import { createMcpServer } from '../../workers/cookie-web-automations/test/helpers.js';

describe.skipIf(!hasTestDatabase())('custom MCP servers migration on PostgreSQL', () => {
  const userId = crypto.randomUUID();
  const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
  const env = {
    MCP_TOKEN_ENCRYPTION_KEY: key,
    ALLOWED_ORIGIN: 'https://mail.infinitywave.online',
  };
  const now = new Date('2026-12-28T16:00:00Z');
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('custom mcp servers');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    await insertUser(sql, { id: userId, email: 'owner@example.com' });
  });

  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  it('adds, authenticates, attaches to an automation, and deletes a custom MCP server', async () => {
    const customUrl = 'https://mcp.linear.example/mcp';
    const { request } = createMcpServer({
      url: customUrl,
      metadata: null,
      token: 'linear-secret-token',
      tools: [{ name: 'list-issues', description: 'Lists issues.' }],
    });

    const createdResp = await createCustomServer(
      sql,
      userId,
      { name: 'Linear', url: customUrl },
      env,
      now,
      request,
    );
    expect(createdResp.status).toBe(201);
    const { connection: created } = await createdResp.json();
    expect(created).toMatchObject({
      name: 'Linear',
      url: customUrl,
      custom: true,
      auth: 'token',
      connected: false,
    });

    const tokenResp = await saveToken(
      sql,
      userId,
      { server: created.server, token: 'linear-secret-token' },
      env,
      now,
      request,
    );
    expect(tokenResp.status).toBe(200);
    expect((await tokenResp.json()).connection).toMatchObject({
      server: created.server,
      connected: true,
      custom: true,
      tools: [{ name: 'list-issues', title: '', description: 'Lists issues.', readOnly: false }],
    });

    const listed = await (await listConnections(sql, userId)).json();
    expect(listed.connections).toContainEqual(
      expect.objectContaining({
        server: created.server,
        name: 'Linear',
        url: customUrl,
        custom: true,
        connected: true,
      }),
    );

    const autoResp = await createAutomation(
      sql,
      userId,
      {
        name: 'Triage Linear issues',
        instruction: 'List open Linear issues.',
        trigger: { type: 'cron', expression: '0 9 * * *', timeZone: 'Europe/London' },
        mcpServers: [created.server],
      },
      now,
    );
    expect(autoResp.status).toBe(201);
    expect((await autoResp.json()).automation.mcpServers).toEqual([created.server]);

    const readResp = await getConnection(sql, userId, created.server, env, now, request);
    expect(readResp.status).toBe(200);

    const deletedResp = await deleteCustomServer(sql, userId, { server: created.server });
    expect(deletedResp.status).toBe(200);

    const afterDelete = await getConnection(sql, userId, created.server, env, now, request);
    expect(afterDelete.status).toBe(404);
  });
});
