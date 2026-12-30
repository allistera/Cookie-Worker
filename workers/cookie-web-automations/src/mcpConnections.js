// A person's connections to the MCP servers in the directory (mcpServers.js)
// as well as any custom MCP servers they added by address (custom_mcp_servers).
//
//   GET    /mcp-connections                 which servers the caller is
//                                           connected to (built-in + custom)
//   GET    /mcp-connections?server=<id>     how the server is signed in to,
//                                           whether the caller is, and the
//                                           tools it offers
//   POST   /mcp-connections/custom          { name?, url } — add a custom MCP
//                                           server by its public HTTPS address
//   DELETE /mcp-connections/custom          { server } — remove a custom MCP
//                                           server and its stored credentials
//   POST   /mcp-connections/oauth/start     { server } — answers with the
//                                           address to sign in at
//   POST   /mcp-connections/oauth/finish    { state, code } — what that
//                                           sign-in came back with
//   PUT    /mcp-connections                 { server, token } — for a server
//                                           without a sign-in Cookie can run
//   DELETE /mcp-connections                 { server }
//
// What Cookie holds for a connection is encrypted at rest and never sent to
// the browser: these routes answer with whether there is a connection, not
// with what it is made of.

import { allowRequest } from '../../../shared/rate-limit.js';
import { requestPublicHttps } from '../../../shared/safe-https.js';
import { decryptToken, encryptToken } from '../../../shared/token-crypto.js';
import { displayTools, listTools, McpError, openSession } from './mcpClient.js';
import {
  authorizationUrl,
  codeChallenge,
  discoverAuth,
  exchangeCode,
  randomToken,
  refreshTokens,
  registerClient,
} from './mcpOauth.js';
import {
  cleanCustomServerName,
  COOKIE_CONNECTION,
  generateCustomServerId,
  isCustomServerId,
  MCP_SERVERS,
  normalizeCustomServerUrl,
} from './mcpServers.js';
import { COOKIE_RUN_TOOLS } from './tools.js';

// How long a started sign-in can take to come back.
const PENDING_TTL_MS = 10 * 60 * 1000;
// An access token this close to its end is replaced before it is used.
const REFRESH_MARGIN_MS = 60 * 1000;
// Each start registers a client with the server, so starts are rationed.
const START_POLICY = { limit: 10, windowMs: 10 * 60 * 1000 };
const ADD_CUSTOM_POLICY = { limit: 20, windowMs: 10 * 60 * 1000 };
const MAX_CUSTOM_SERVERS = 15;
const MAX_STATE_LENGTH = 200;
const MAX_CODE_LENGTH = 2000;
const TOKEN = /^[\x21-\x7e]{1,500}$/;
const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * @typedef {{MCP_TOKEN_ENCRYPTION_KEY?: string, ALLOWED_ORIGIN?: string}} ConnectionsEnv
 * @typedef {import('./mcpClient.js').PublicRequest} PublicRequest
 * @typedef {import('./runner.js').Report} Report
 * @typedef {{
 *   accessToken: string,
 *   refreshToken?: string | null,
 *   expiresAt?: number | null,
 *   clientId?: string,
 *   clientSecret?: string | null,
 *   tokenEndpoint?: string,
 * }} Credentials
 */

/** @param {string} message @param {number} [status] */
function refuse(message, status = 400) {
  return Response.json({ error: message }, { status, headers: NO_STORE });
}

function notConfigured() {
  return refuse('MCP connections are not configured for this deployment', 503);
}

/**
 * Resolves either a built-in directory server or an owned custom MCP server.
 * Avoids touching the database for built-in servers and non-custom ids.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {unknown} id
 * @returns {Promise<import('./mcpServers.js').McpServer | null>}
 */
export async function resolveServer(sql, userId, id) {
  if (typeof id === 'string' && Object.hasOwn(MCP_SERVERS, id)) return MCP_SERVERS[id];
  if (!isCustomServerId(id)) return null;
  const [row] = await sql`
    SELECT id, name, url, auth_mode AS "authMode"
    FROM custom_mcp_servers
    WHERE user_id = ${userId} AND id = ${id}
  `;
  if (!row) return null;
  return {
    id: String(row.id),
    name: String(row.name),
    url: String(row.url),
    custom: true,
    authMode: row.authMode ?? null,
  };
}

/** Where a sign-in comes back to: Cookie-Web's connection page. */
/** @param {ConnectionsEnv} env */
function redirectUri(env) {
  return `${env.ALLOWED_ORIGIN}/automations/connection`;
}

/**
 * @param {import('./mcpServers.js').McpServer} server
 * @param {ConnectionsEnv} env
 * @param {{auth: string, connected: boolean, connectedAt?: unknown, tools?: unknown, toolsError?: string | null}} state
 * @param {number} [status]
 */
function present(server, env, state, status = 200) {
  return Response.json(
    {
      connection: {
        server: server.id,
        name: server.name,
        url: server.url,
        ...(server.custom ? { custom: true } : {}),
        configured: Boolean(env.MCP_TOKEN_ENCRYPTION_KEY),
        auth: state.auth,
        connected: state.connected,
        connectedAt: state.connectedAt ?? null,
        tools: state.tools ?? null,
        toolsError: state.toolsError ?? null,
      },
    },
    { status, headers: NO_STORE },
  );
}

/** A connection that cannot be used, with words for the person. */
export class ConnectionError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ConnectionError';
  }
}

/**
 * A session with a server the person has connected, through what Cookie
 * holds for them. An OAuth access token that has run out, or that the server
 * turns away, is replaced once. Throws ConnectionError when there is no
 * usable connection.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {import('./mcpServers.js').McpServer} server
 * @param {unknown} stored The row's `credentials`, as stored; empty when the
 *   person has not connected the server.
 * @param {string | undefined} key
 * @param {Date} now
 * @param {PublicRequest} [request]
 * @returns {Promise<import('./mcpClient.js').McpSession>}
 */
export async function openConnection(
  sql,
  userId,
  server,
  stored,
  key,
  now,
  request = requestPublicHttps,
) {
  if ((typeof stored !== 'string' || !stored) && server.authMode === 'none') {
    try {
      return await openSession(server.url, { request });
    } catch {
      throw new ConnectionError(`${server.name}'s MCP server could not be reached. Try again.`);
    }
  }
  if (typeof stored !== 'string' || !stored) {
    throw new ConnectionError(`${server.name} is not connected. Connect it in Connections.`);
  }
  /** @type {Credentials | null} */
  let credentials = null;
  try {
    if (key) credentials = JSON.parse(await decryptToken(stored, key));
  } catch {
    credentials = null;
  }
  if (!key || !credentials) {
    throw new ConnectionError('The saved sign-in could not be read. Connect again.');
  }
  let saved = credentials;
  const canRefresh = Boolean(saved.refreshToken && saved.tokenEndpoint && saved.clientId);
  let token = saved.accessToken;
  // A refresh token works once: a server that sees one again can withdraw the
  // whole sign-in. Two runs may find the same access token run out, so the row
  // is locked, and whoever comes second takes the tokens the first one saved.
  const refreshLocked = async (/** @type {import('postgres').TransactionSql} */ tx) => {
    const [row] = await tx`
      SELECT credentials FROM mcp_connections
      WHERE user_id = ${userId} AND server = ${server.id}
      FOR UPDATE
    `;
    if (!row?.credentials) {
      throw new ConnectionError(`${server.name} is not connected. Connect it in Connections.`);
    }
    if (row.credentials !== stored) {
      saved = JSON.parse(await decryptToken(row.credentials, key));
      if (saved.accessToken !== token) {
        token = saved.accessToken;
        return;
      }
    }
    const tokens = await refreshTokens(
      {
        tokenEndpoint: /** @type {string} */ (saved.tokenEndpoint),
        client: {
          clientId: /** @type {string} */ (saved.clientId),
          clientSecret: saved.clientSecret ?? null,
        },
        refreshToken: /** @type {string} */ (saved.refreshToken),
        resource: server.url,
      },
      now,
      request,
    );
    token = tokens.accessToken;
    const sealed = await encryptToken(JSON.stringify({ ...saved, ...tokens }), key);
    await tx`
      UPDATE mcp_connections SET credentials = ${sealed}, updated_at = ${now}
      WHERE user_id = ${userId} AND server = ${server.id}
    `;
  };
  const refresh = () => sql.begin(refreshLocked);

  let refreshed = false;
  try {
    const expiresAt = saved.expiresAt ?? null;
    if (expiresAt !== null && expiresAt - now.getTime() < REFRESH_MARGIN_MS && canRefresh) {
      await refresh();
      refreshed = true;
    }
    try {
      return await openSession(server.url, { token, request });
    } catch (error) {
      const turnedAway = error instanceof McpError && error.status === 401;
      if (!turnedAway || refreshed || !canRefresh) throw error;
      await refresh();
      return await openSession(server.url, { token, request });
    }
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    const refused =
      (error instanceof McpError && (error.status === 401 || error.status === 403)) ||
      (error instanceof Error && error.name === 'OAuthError');
    throw new ConnectionError(
      refused
        ? `${server.name} no longer accepts Cookie's sign-in. Connect again.`
        : `${server.name}'s MCP server could not be reached. Try again.`,
    );
  }
}

/**
 * Which servers the caller is connected to, from what is stored: no server
 * is asked. An automation's settings list these.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 */
export async function listConnections(sql, userId) {
  const rows = await sql`
    SELECT server FROM mcp_connections WHERE user_id = ${userId} AND credentials IS NOT NULL
  `;
  const customRows = await sql`
    SELECT id, name, url, auth_mode AS "authMode"
    FROM custom_mcp_servers
    WHERE user_id = ${userId}
    ORDER BY created_at, id
  `;
  const connected = new Set(rows.map((row) => row.server));
  return Response.json(
    {
      connections: [
        { server: COOKIE_CONNECTION.id, name: COOKIE_CONNECTION.name, connected: true },
        ...Object.values(MCP_SERVERS).map((server) => ({
          server: server.id,
          name: server.name,
          connected: connected.has(server.id),
        })),
        ...customRows.map((row) => ({
          server: String(row.id),
          name: String(row.name),
          url: String(row.url),
          custom: true,
          auth: row.authMode ?? null,
          connected: row.authMode === 'none' || connected.has(String(row.id)),
        })),
      ],
    },
    { headers: NO_STORE },
  );
}

/**
 * Adds a custom remote MCP server by its public HTTPS address, probing the
 * server first to verify it responds and detect how it authenticates.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {ConnectionsEnv} env
 * @param {Date} now
 * @param {PublicRequest} [request]
 */
export async function createCustomServer(
  sql,
  userId,
  body,
  env,
  now,
  request = requestPublicHttps,
) {
  const url = normalizeCustomServerUrl(body.url);
  if (!url) return refuse('Enter a valid public https:// MCP server address.');
  const name = cleanCustomServerName(body.name, url);
  if (!name) return refuse('Enter a name for this MCP server.');
  if (!(await allowRequest(sql, userId, 'mcp_custom_add', ADD_CUSTOM_POLICY))) {
    return refuse('Too many custom servers were added recently. Try again in a few minutes.', 429);
  }
  const existing = await sql`
    SELECT id, url FROM custom_mcp_servers WHERE user_id = ${userId}
  `;
  if (existing.some((row) => row.url === url)) {
    return refuse('This MCP server is already added.', 409);
  }
  if (existing.length >= MAX_CUSTOM_SERVERS) {
    return refuse(`An account can have at most ${MAX_CUSTOM_SERVERS} custom MCP servers.`, 409);
  }
  const found = await discoverAuth(url, request);
  if (!found) {
    return refuse(
      'Could not reach an MCP server at that address. Check the URL and try again.',
      502,
    );
  }
  /** @type {import('./mcpClient.js').McpTool[] | null} */
  let tools = null;
  if (found.auth === 'none') {
    try {
      tools = await listTools(url, { request });
    } catch {
      return refuse('That address did not respond as an MCP server.');
    }
  }
  const id = generateCustomServerId();
  const [created] = await sql`
    INSERT INTO custom_mcp_servers (id, user_id, name, url, auth_mode, created_at, updated_at)
    VALUES (${id}, ${userId}, ${name}, ${url}, ${found.auth}, ${now}, ${now})
    RETURNING id, name, url, auth_mode AS "authMode"
  `;
  const server = {
    id: String(created?.id ?? id),
    name: String(created?.name ?? name),
    url: String(created?.url ?? url),
    custom: true,
    authMode: /** @type {'none' | 'oauth' | 'token'} */ (created?.authMode ?? found.auth),
  };
  return present(
    server,
    env,
    {
      auth: server.authMode,
      connected: server.authMode === 'none',
      connectedAt: server.authMode === 'none' ? now : null,
      tools,
    },
    201,
  );
}

/**
 * Permanently removes a user-added custom MCP server along with any saved
 * credentials for it.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function deleteCustomServer(sql, userId, body) {
  if (!isCustomServerId(body?.server)) return refuse('Unknown server', 404);
  const deleted = await sql.begin(async (tx) => {
    await tx`
      DELETE FROM mcp_connections WHERE user_id = ${userId} AND server = ${body.server}
    `;
    return tx`
      DELETE FROM custom_mcp_servers
      WHERE user_id = ${userId} AND id = ${body.server}
      RETURNING id
    `;
  });
  if (!deleted.length) return refuse('Unknown server', 404);
  return Response.json({ ok: true }, { headers: NO_STORE });
}

/**
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {unknown} serverId
 * @param {ConnectionsEnv} env
 * @param {Date} now
 * @param {PublicRequest} [request]
 */
export async function getConnection(sql, userId, serverId, env, now, request = requestPublicHttps) {
  if (serverId === COOKIE_CONNECTION.id) {
    return Response.json(
      {
        connection: {
          server: COOKIE_CONNECTION.id,
          name: COOKIE_CONNECTION.name,
          configured: true,
          auth: 'none',
          connected: true,
          tools: displayTools(COOKIE_RUN_TOOLS),
        },
      },
      { headers: NO_STORE },
    );
  }
  const server = await resolveServer(sql, userId, serverId);
  if (!server) return refuse('Unknown server', 404);
  const [row] = await sql`
    SELECT auth, credentials, connected_at AS "connectedAt"
    FROM mcp_connections
    WHERE user_id = ${userId} AND server = ${server.id}
  `;
  if (row?.credentials) {
    const state = { auth: row.auth, connected: true, connectedAt: row.connectedAt };
    try {
      const session = await openConnection(
        sql,
        userId,
        server,
        row.credentials,
        env.MCP_TOKEN_ENCRYPTION_KEY,
        now,
        request,
      );
      return present(server, env, { ...state, tools: displayTools(await session.tools()) });
    } catch (error) {
      return present(server, env, {
        ...state,
        toolsError:
          error instanceof ConnectionError
            ? error.message
            : `${server.name}'s tools could not be listed. Try again.`,
      });
    }
  }

  const found = await discoverAuth(server.url, request);
  if (!found) return refuse(`${server.name}'s MCP server could not be reached. Try again.`, 502);
  if (server.custom && found.auth !== server.authMode) {
    await sql`
      UPDATE custom_mcp_servers SET auth_mode = ${found.auth}, updated_at = ${now}
      WHERE user_id = ${userId} AND id = ${server.id}
    `;
  }
  if (found.auth !== 'none') return present(server, env, { auth: found.auth, connected: false });
  // A server that asks for no sign-in lists its tools to anyone.
  const openConnected = Boolean(server.custom);
  try {
    const tools = await listTools(server.url, { request });
    return present(server, env, { auth: 'none', connected: openConnected, tools });
  } catch {
    return present(server, env, {
      auth: 'none',
      connected: openConnected,
      toolsError: `${server.name}'s tools could not be listed. Try again.`,
    });
  }
}

/**
 * Starts an OAuth sign-in: registers Cookie with the server, keeps the PKCE
 * verifier for the callback and answers with where to send the person.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {ConnectionsEnv} env
 * @param {Date} now
 * @param {Report} report
 * @param {PublicRequest} [request]
 */
export async function startOauth(
  sql,
  userId,
  body,
  env,
  now,
  report,
  request = requestPublicHttps,
) {
  const key = env.MCP_TOKEN_ENCRYPTION_KEY;
  if (!key) return notConfigured();
  const server = await resolveServer(sql, userId, body.server);
  if (!server) return refuse('Unknown server', 404);
  if (!(await allowRequest(sql, userId, 'mcp_oauth_start', START_POLICY))) {
    return refuse('Too many sign-ins were started. Try again in a few minutes.', 429);
  }
  const found = await discoverAuth(server.url, request);
  if (!found) return refuse(`${server.name}'s MCP server could not be reached. Try again.`, 502);
  if (found.auth !== 'oauth') {
    return refuse(`${server.name} does not offer a sign-in Cookie can use.`, 409);
  }

  const redirect = redirectUri(env);
  let client;
  try {
    client = await registerClient(found.oauth, redirect, request);
  } catch (error) {
    report('mcp_oauth_register', error, { server: server.id });
    return refuse(`${server.name} did not let Cookie start a sign-in. Try again.`, 502);
  }
  const state = randomToken();
  const verifier = randomToken();
  const pending = await encryptToken(
    JSON.stringify({
      verifier,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      tokenEndpoint: found.oauth.tokenEndpoint,
      redirectUri: redirect,
      expiresAt: now.getTime() + PENDING_TTL_MS,
    }),
    key,
  );
  await sql`
    INSERT INTO mcp_connections (user_id, server, pending, pending_state)
    VALUES (${userId}, ${server.id}, ${pending}, ${state})
    ON CONFLICT (user_id, server) DO UPDATE
    SET pending = EXCLUDED.pending, pending_state = EXCLUDED.pending_state, updated_at = ${now}
  `;
  return Response.json(
    {
      authorizationUrl: authorizationUrl(found.oauth, {
        clientId: client.clientId,
        redirectUri: redirect,
        state,
        challenge: await codeChallenge(verifier),
        resource: server.url,
      }),
    },
    { headers: NO_STORE },
  );
}

/**
 * Finishes the sign-in `state` belongs to with the code it came back with.
 * The state is matched against the caller's own rows, so a code is only ever
 * traded for the account that started the sign-in.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {ConnectionsEnv} env
 * @param {Date} now
 * @param {Report} report
 * @param {PublicRequest} [request]
 */
export async function finishOauth(
  sql,
  userId,
  body,
  env,
  now,
  report,
  request = requestPublicHttps,
) {
  const key = env.MCP_TOKEN_ENCRYPTION_KEY;
  if (!key) return notConfigured();
  const { state, code } = body;
  if (
    typeof state !== 'string' ||
    typeof code !== 'string' ||
    !state ||
    !code ||
    state.length > MAX_STATE_LENGTH ||
    code.length > MAX_CODE_LENGTH
  ) {
    return refuse('state and code are required');
  }
  // Atomically claim and clear the pending sign-in so concurrent callbacks
  // cannot both exchange the code and an older callback cannot wipe a newer
  // startOauth flow.
  const [row] = await sql`
    WITH claimed AS (
      SELECT server, pending
      FROM mcp_connections
      WHERE user_id = ${userId} AND pending_state = ${state}
      FOR UPDATE
    ),
    cleared AS (
      UPDATE mcp_connections m
      SET pending = NULL, pending_state = NULL, updated_at = ${now}
      FROM claimed c
      WHERE m.user_id = ${userId} AND m.server = c.server AND m.pending_state = ${state}
      RETURNING m.server
    )
    SELECT c.server, c.pending
    FROM claimed c
    JOIN cleared cl ON cl.server = c.server
  `;
  const server = await resolveServer(sql, userId, row?.server);
  if (!server) {
    return refuse('This sign-in is not one Cookie started, or it was already used. Start again.');
  }
  let pending;
  try {
    pending = JSON.parse(await decryptToken(row.pending, key));
  } catch {
    return refuse('This sign-in could not be read. Start again.');
  }
  if (!(pending.expiresAt > now.getTime())) {
    return refuse('This sign-in took too long. Start again.');
  }

  let tokens;
  try {
    tokens = await exchangeCode(
      {
        tokenEndpoint: pending.tokenEndpoint,
        client: { clientId: pending.clientId, clientSecret: pending.clientSecret ?? null },
        code,
        verifier: pending.verifier,
        redirectUri: pending.redirectUri,
        resource: server.url,
      },
      now,
      request,
    );
  } catch (error) {
    report('mcp_oauth_exchange', error, { server: server.id });
    return refuse(`${server.name} did not accept the sign-in. Try again.`, 502);
  }
  /** @type {Credentials} */
  const credentials = {
    ...tokens,
    clientId: pending.clientId,
    clientSecret: pending.clientSecret ?? null,
    tokenEndpoint: pending.tokenEndpoint,
  };
  const stored = await encryptToken(JSON.stringify(credentials), key);
  await sql`
    UPDATE mcp_connections
    SET auth = 'oauth', credentials = ${stored}, connected_at = ${now}, updated_at = ${now}
    WHERE user_id = ${userId} AND server = ${server.id}
  `;
  return Response.json({ server: server.id }, { headers: NO_STORE });
}

/**
 * Connects with a pasted token, checked by listing the server's tools.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 * @param {ConnectionsEnv} env
 * @param {Date} now
 * @param {PublicRequest} [request]
 */
export async function saveToken(sql, userId, body, env, now, request = requestPublicHttps) {
  const key = env.MCP_TOKEN_ENCRYPTION_KEY;
  if (!key) return notConfigured();
  const server = await resolveServer(sql, userId, body.server);
  if (!server) return refuse('Unknown server', 404);
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!TOKEN.test(token)) return refuse('token must be 1 to 500 characters without spaces');

  let tools;
  try {
    tools = await listTools(server.url, { token, request });
  } catch (error) {
    const refused = error instanceof McpError && (error.status === 401 || error.status === 403);
    return refused
      ? refuse(`${server.name} refused that token.`)
      : refuse(`${server.name}'s MCP server could not be reached. Try again.`, 502);
  }
  /** @type {Credentials} */
  const credentials = { accessToken: token };
  const stored = await encryptToken(JSON.stringify(credentials), key);
  await sql`
    INSERT INTO mcp_connections (user_id, server, auth, credentials, connected_at)
    VALUES (${userId}, ${server.id}, 'token', ${stored}, ${now})
    ON CONFLICT (user_id, server) DO UPDATE
    SET auth = 'token', credentials = EXCLUDED.credentials, connected_at = ${now},
        pending = NULL, pending_state = NULL, updated_at = ${now}
  `;
  return present(server, env, { auth: 'token', connected: true, connectedAt: now, tools });
}

/**
 * Forgets the connection. The server is not told; a token Cookie held stays
 * valid there until it runs out or is revoked in that service.
 *
 * @param {import('postgres').Sql} sql
 * @param {string} userId
 * @param {any} body
 */
export async function deleteConnection(sql, userId, body) {
  const server = await resolveServer(sql, userId, body.server);
  if (!server) return refuse('Unknown server', 404);
  await sql`DELETE FROM mcp_connections WHERE user_id = ${userId} AND server = ${server.id}`;
  return Response.json({ ok: true }, { headers: NO_STORE });
}
