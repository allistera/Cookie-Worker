import { describe, expect, test, vi } from 'vitest';
import { decryptToken, encryptToken } from '../../../shared/token-crypto.js';
import {
  deleteConnection,
  finishOauth,
  getConnection,
  listConnections,
  saveToken,
  startOauth,
} from '../src/mcpConnections.js';
import { createMcpServer, createMockSql, createPublicRequest, MCP_URL } from './helpers.js';

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const ENV = { MCP_TOKEN_ENCRYPTION_KEY: KEY, ALLOWED_ORIGIN: 'https://mail.infinitywave.online' };
const USER = 'user-1';
const NOW = new Date('2026-11-29T12:00:00Z');
const REDIRECT = 'https://mail.infinitywave.online/automations/connection';
const TOOLS = [{ name: 'find-tasks', title: '', description: 'Finds tasks.', readOnly: true }];
const OAUTH_CREDENTIALS = {
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  expiresAt: NOW.getTime() + 3600_000,
  clientId: 'client-1',
  clientSecret: null,
  tokenEndpoint: 'https://todoist.com/oauth/access_token',
};

const seal = (/** @type {unknown} */ value) => encryptToken(JSON.stringify(value), KEY);
const open = async (/** @type {string} */ stored) => JSON.parse(await decryptToken(stored, KEY));
const report = vi.fn();

describe('getConnection', () => {
  test('refuses a server that is not in the directory', async () => {
    const response = await getConnection(createMockSql(), USER, 'constructor', ENV, NOW);
    expect(response.status).toBe(404);
  });

  test('says how to sign in to a server the caller has not connected', async () => {
    const { request } = createMcpServer();
    const response = await getConnection(createMockSql([[]]), USER, 'todoist', ENV, NOW, request);

    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
      connection: {
        server: 'todoist',
        name: 'Todoist',
        url: MCP_URL,
        configured: true,
        auth: 'oauth',
        connected: false,
        connectedAt: null,
        tools: null,
        toolsError: null,
      },
    });
  });

  test('offers a token for a server without a sign-in Cookie can run', async () => {
    const { request } = createMcpServer({ metadata: null });
    const response = await getConnection(createMockSql([[]]), USER, 'todoist', {}, NOW, request);
    expect((await response.json()).connection).toMatchObject({ auth: 'token', configured: false });
  });

  test('answers 502 when the server cannot be reached', async () => {
    const { request } = createPublicRequest(() => ({ status: 500, json: {} }));
    const response = await getConnection(createMockSql([[]]), USER, 'todoist', ENV, NOW, request);
    expect(response.status).toBe(502);
    expect((await response.json()).error).toBe(
      "Todoist's MCP server could not be reached. Try again.",
    );
  });

  test('lists a connected server’s tools without sending what Cookie holds', async () => {
    const { request } = createMcpServer();
    const row = { auth: 'oauth', credentials: await seal(OAUTH_CREDENTIALS), connectedAt: NOW };
    const response = await getConnection(
      createMockSql([[row]]),
      USER,
      'todoist',
      ENV,
      NOW,
      request,
    );

    const text = await response.text();
    expect(JSON.parse(text).connection).toMatchObject({
      auth: 'oauth',
      connected: true,
      tools: TOOLS,
      toolsError: null,
    });
    expect(text).not.toContain('access-1');
    expect(text).not.toContain('refresh-1');
  });

  test('replaces an access token that has run out before listing', async () => {
    const { request, requests } = createMcpServer({
      token: 'access-2',
      tokens: () => ({ json: { access_token: 'access-2', expires_in: 3600 } }),
    });
    const row = { auth: 'oauth', credentials: await seal({ ...OAUTH_CREDENTIALS, expiresAt: 1 }) };
    const sql = createMockSql([[row], [row]]);

    const response = await getConnection(sql, USER, 'todoist', ENV, NOW, request);

    expect((await response.json()).connection.tools).toEqual(TOOLS);
    expect(requests[0].body).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
    });
    expect(sql.begin).toHaveBeenCalledOnce();
    expect(sql.calls[1].text).toContain('FOR UPDATE');
    expect(sql.calls[2].text).toContain('UPDATE mcp_connections SET credentials');
    expect(await open(sql.calls[2].values[0])).toMatchObject({
      accessToken: 'access-2',
      refreshToken: 'refresh-1',
      expiresAt: NOW.getTime() + 3600_000,
    });
  });

  // Todoist withdrew the sign-in when two automations used one refresh token.
  test('takes the tokens another run saved instead of using the refresh token again', async () => {
    const { request, requests } = createMcpServer({ token: 'access-2' });
    const before = await seal({ ...OAUTH_CREDENTIALS, expiresAt: 1 });
    const after = await seal({
      ...OAUTH_CREDENTIALS,
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
    });
    const sql = createMockSql([[{ auth: 'oauth', credentials: before }], [{ credentials: after }]]);

    const response = await getConnection(sql, USER, 'todoist', ENV, NOW, request);

    expect((await response.json()).connection.tools).toEqual(TOOLS);
    expect(requests.some((sent) => sent.body.grant_type === 'refresh_token')).toBe(false);
    expect(sql.calls).toHaveLength(2);
  });

  test('says a connection removed while it was being refreshed is gone', async () => {
    const { request } = createMcpServer();
    const credentials = await seal({ ...OAUTH_CREDENTIALS, expiresAt: 1 });
    const sql = createMockSql([[{ auth: 'oauth', credentials }], []]);

    const response = await getConnection(sql, USER, 'todoist', ENV, NOW, request);

    expect((await response.json()).connection.toolsError).toBe(
      'Todoist is not connected. Connect it in Connections.',
    );
  });

  test('refreshes once when the server turns a token away, then asks to connect again', async () => {
    // The server accepts neither the saved token nor the refreshed one.
    const { request, requests } = createMcpServer({
      token: 'never',
      tokens: () => ({ json: { access_token: 'access-2' } }),
    });
    const row = { auth: 'oauth', credentials: await seal(OAUTH_CREDENTIALS) };
    const sql = createMockSql([[row], [row]]);

    const response = await getConnection(sql, USER, 'todoist', ENV, NOW, request);

    expect((await response.json()).connection).toMatchObject({
      connected: true,
      tools: null,
      toolsError: "Todoist no longer accepts Cookie's sign-in. Connect again.",
    });
    expect(requests.filter((sent) => sent.body.grant_type === 'refresh_token')).toHaveLength(1);
  });

  test('asks to connect again when what was saved cannot be read', async () => {
    const row = { auth: 'token', credentials: 'v1:not:valid' };
    const response = await getConnection(createMockSql([[row]]), USER, 'todoist', ENV, NOW);
    expect((await response.json()).connection).toMatchObject({
      connected: true,
      toolsError: 'The saved sign-in could not be read. Connect again.',
    });
  });
});

describe('startOauth', () => {
  test('is refused until the encryption key is set', async () => {
    const response = await startOauth(
      createMockSql(),
      USER,
      { server: 'todoist' },
      {},
      NOW,
      report,
    );
    expect(response.status).toBe(503);
  });

  test('registers Cookie, keeps the verifier encrypted and answers with the sign-in address', async () => {
    const { request } = createMcpServer();
    const sql = createMockSql([[{ allowed: true }]]);

    const response = await startOauth(sql, USER, { server: 'todoist' }, ENV, NOW, report, request);

    const url = new URL((await response.json()).authorizationUrl);
    expect(url.origin + url.pathname).toBe('https://todoist.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('client-1');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('resource')).toBe(MCP_URL);

    const [userId, server, pending, state] = sql.calls[1].values;
    expect([userId, server]).toEqual([USER, 'todoist']);
    expect(state).toBe(url.searchParams.get('state'));
    expect(String(pending)).not.toContain('client-1');
    expect(await open(pending)).toMatchObject({
      clientId: 'client-1',
      tokenEndpoint: 'https://todoist.com/oauth/access_token',
      redirectUri: REDIRECT,
      expiresAt: NOW.getTime() + 600_000,
    });
  });

  test('is rationed', async () => {
    const sql = createMockSql([[{ allowed: false }]]);
    const response = await startOauth(sql, USER, { server: 'todoist' }, ENV, NOW, report);
    expect(response.status).toBe(429);
  });

  test('is refused for a server that only takes a token', async () => {
    const { request } = createMcpServer({ metadata: null });
    const sql = createMockSql([[{ allowed: true }]]);
    const response = await startOauth(sql, USER, { server: 'todoist' }, ENV, NOW, report, request);
    expect(response.status).toBe(409);
    expect(sql.calls).toHaveLength(1);
  });
});

describe('finishOauth', () => {
  const pendingRow = async (overrides = {}) => ({
    server: 'todoist',
    pending: await seal({
      verifier: 'verifier-1',
      clientId: 'client-1',
      clientSecret: null,
      tokenEndpoint: 'https://todoist.com/oauth/access_token',
      redirectUri: REDIRECT,
      expiresAt: NOW.getTime() + 60_000,
      ...overrides,
    }),
  });
  const body = { state: 'state-1', code: 'code-1' };

  test('trades the code for tokens and stores them encrypted', async () => {
    const { request, requests } = createMcpServer();
    const sql = createMockSql([[await pendingRow()]]);

    const response = await finishOauth(sql, USER, body, ENV, NOW, report, request);

    expect(await response.json()).toEqual({ server: 'todoist' });
    expect(sql.calls[0].values).toEqual([USER, 'state-1']);
    expect(requests[0].body).toMatchObject({
      grant_type: 'authorization_code',
      code: 'code-1',
      code_verifier: 'verifier-1',
      redirect_uri: REDIRECT,
    });
    expect(sql.calls[1].text).toContain('pending = NULL');
    expect(sql.calls[2].text).toContain("auth = 'oauth'");
    expect(String(sql.calls[2].values[0])).not.toContain('access-1');
    expect(await open(sql.calls[2].values[0])).toEqual(OAUTH_CREDENTIALS);
  });

  test('refuses a state the caller did not start', async () => {
    const sql = createMockSql([[]]);
    const response = await finishOauth(sql, USER, body, ENV, NOW, report);
    expect(response.status).toBe(400);
    expect(sql.calls).toHaveLength(1);
  });

  test('refuses a sign-in that took too long, and uses it up', async () => {
    const { request, requests } = createMcpServer();
    const sql = createMockSql([[await pendingRow({ expiresAt: NOW.getTime() - 1 })]]);

    const response = await finishOauth(sql, USER, body, ENV, NOW, report, request);

    expect((await response.json()).error).toBe('This sign-in took too long. Start again.');
    expect(sql.calls[1].text).toContain('pending = NULL');
    expect(requests).toHaveLength(0);
  });

  test('answers 502 and stores nothing when the code is not accepted', async () => {
    const { request } = createMcpServer({
      tokens: () => ({ status: 400, json: { error: 'invalid_grant' } }),
    });
    const sql = createMockSql([[await pendingRow()]]);

    const response = await finishOauth(sql, USER, body, ENV, NOW, report, request);

    expect(response.status).toBe(502);
    expect(sql.calls).toHaveLength(2);
    expect(report).toHaveBeenCalledWith('mcp_oauth_exchange', expect.any(Error), {
      server: 'todoist',
    });
  });

  test('wants both the state and the code', async () => {
    for (const bad of [{}, { state: 'state-1' }, { state: 1, code: 'code-1' }]) {
      const response = await finishOauth(createMockSql(), USER, bad, ENV, NOW, report);
      expect(response.status).toBe(400);
    }
  });
});

describe('saveToken', () => {
  test('checks the token against the server and stores it encrypted', async () => {
    const { request } = createMcpServer({ token: 'pasted-token' });
    const sql = createMockSql();

    const response = await saveToken(
      sql,
      USER,
      { server: 'todoist', token: ' pasted-token ' },
      ENV,
      NOW,
      request,
    );

    const text = await response.text();
    expect(JSON.parse(text).connection).toMatchObject({
      auth: 'token',
      connected: true,
      tools: TOOLS,
    });
    expect(text).not.toContain('pasted-token');
    expect(sql.calls[0].text).toContain("'token'");
    expect(await open(sql.calls[0].values[2])).toEqual({ accessToken: 'pasted-token' });
  });

  test('refuses a token the server turns away, and stores nothing', async () => {
    const { request } = createMcpServer();
    const sql = createMockSql();
    const response = await saveToken(
      sql,
      USER,
      { server: 'todoist', token: 'wrong' },
      ENV,
      NOW,
      request,
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Todoist refused that token.');
    expect(sql.calls).toHaveLength(0);
  });

  test('refuses an empty token or one with spaces', async () => {
    for (const token of ['', 'two words', undefined]) {
      const response = await saveToken(
        createMockSql(),
        USER,
        { server: 'todoist', token },
        ENV,
        NOW,
      );
      expect(response.status).toBe(400);
    }
  });
});

describe('deleteConnection', () => {
  test('forgets the caller’s connection to that server', async () => {
    const sql = createMockSql();
    const response = await deleteConnection(sql, USER, { server: 'todoist' });

    expect(await response.json()).toEqual({ ok: true });
    expect(sql.calls[0].text).toContain('DELETE FROM mcp_connections');
    expect(sql.calls[0].values).toEqual([USER, 'todoist']);
  });

  test('refuses a server that is not in the directory', async () => {
    const response = await deleteConnection(createMockSql(), USER, { server: 'nope' });
    expect(response.status).toBe(404);
  });
});

describe('listConnections', () => {
  test('says which servers in the directory the caller has connected, from what is stored', async () => {
    const connected = await listConnections(createMockSql([[{ server: 'todoist' }]]), USER);
    expect(connected.headers.get('Cache-Control')).toBe('no-store');
    expect(await connected.json()).toEqual({
      connections: [
        { server: 'cookie', name: 'Cookie', connected: true },
        { server: 'todoist', name: 'Todoist', connected: true },
      ],
    });

    const sql = createMockSql([[]]);
    const none = await listConnections(sql, USER);
    expect(await none.json()).toEqual({
      connections: [
        { server: 'cookie', name: 'Cookie', connected: true },
        { server: 'todoist', name: 'Todoist', connected: false },
      ],
    });
    expect(sql.calls[0].text).toContain('credentials IS NOT NULL');
  });
});
