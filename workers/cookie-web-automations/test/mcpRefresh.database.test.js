import postgres from 'postgres';
import { expect, test } from 'vitest';
import { insertUser } from '../../../test/database/fixtures.js';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { decryptToken, encryptToken } from '../../../shared/token-crypto.js';
import { openConnection } from '../src/mcpConnections.js';
import { MCP_SERVERS } from '../src/mcpServers.js';
import { createMcpServer } from './helpers.js';

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const USER_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-12T15:00:00Z');

// Real Postgres, two connections: two runs that find the same access token
// run out must use its refresh token once between them.
test.skipIf(!hasTestDatabase())('two runs at once use a refresh token only once', async () => {
  const db = await createMigratedDatabase('mcp refresh');
  const admin = postgres(db.url, { max: 1, onnotice: () => {} });
  const connect = () => postgres(db.url, { max: 1 });
  const clients = [connect(), connect()];
  try {
    await insertUser(admin, { id: USER_ID });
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
      INSERT INTO mcp_connections (user_id, server, auth, credentials, connected_at)
      VALUES (${USER_ID}, 'todoist', 'oauth', ${stored}, ${NOW})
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
    const [row] = await admin`SELECT credentials FROM mcp_connections`;
    expect(JSON.parse(await decryptToken(row.credentials, KEY))).toMatchObject({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
    });
  } finally {
    await Promise.all(clients.map((sql) => sql.end()));
    await admin.end();
    await db.drop();
  }
});
