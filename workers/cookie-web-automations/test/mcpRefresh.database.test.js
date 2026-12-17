/// <reference types="vite/client" />
import postgres from 'postgres';
import { expect, test } from 'vitest';
import { decryptToken, encryptToken } from '../../../shared/token-crypto.js';
import { openConnection } from '../src/mcpConnections.js';
import { MCP_SERVERS } from '../src/mcpServers.js';
import { createMcpServer } from './helpers.js';

const databaseUrl = import.meta.env.SCREENING_RETENTION_TEST_DATABASE_URL;

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const USER_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-12T15:00:00Z');

// Real Postgres, two connections: two runs that find the same access token
// run out must use its refresh token once between them.
test.skipIf(!databaseUrl)('two runs at once use a refresh token only once', async () => {
  const schema = `mcp_refresh_${Date.now()}`;
  const admin = postgres(/** @type {string} */ (databaseUrl), { max: 1, onnotice: () => {} });
  const connect = () =>
    postgres(/** @type {string} */ (databaseUrl), {
      max: 1,
      connection: { search_path: schema },
    });
  const clients = [connect(), connect()];
  try {
    await admin.unsafe(`
      CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.mcp_connections (
        user_id uuid NOT NULL, server text NOT NULL, credentials text,
        updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, server)
      );
    `);
    const stored = await encryptToken(
      JSON.stringify({
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        expiresAt: 1,
        clientId: 'client-1',
        tokenEndpoint: 'https://todoist.com/oauth/access_token',
      }),
      KEY,
    );
    await admin`
      INSERT INTO ${admin(schema)}.mcp_connections (user_id, server, credentials)
      VALUES (${USER_ID}, 'todoist', ${stored})
    `;
    const { request, requests } = createMcpServer({
      token: 'access-2',
      tokens: () => ({
        json: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 },
      }),
    });

    const sessions = await Promise.all(
      clients.map((sql) =>
        openConnection(sql, USER_ID, MCP_SERVERS.todoist, stored, KEY, NOW, request),
      ),
    );

    expect(sessions).toHaveLength(2);
    expect(requests.filter((sent) => sent.body.grant_type === 'refresh_token')).toHaveLength(1);
    const [row] = await admin`SELECT credentials FROM ${admin(schema)}.mcp_connections`;
    expect(JSON.parse(await decryptToken(row.credentials, KEY))).toMatchObject({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
    });
  } finally {
    await Promise.all(clients.map((sql) => sql.end()));
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
