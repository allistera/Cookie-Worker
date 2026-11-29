// OAuth for an MCP server, as the MCP authorization spec lays it out: find
// the server's authorization server (RFC 9728, RFC 8414), register Cookie
// with it (RFC 7591), then run the authorization code flow with PKCE.
//
// The endpoints come from metadata the server publishes, so every request
// goes through shared/safe-https.js like the MCP requests themselves.

import { requestPublicHttps } from '../../../shared/safe-https.js';
import { bytesToBase64Url } from '../../../shared/token-crypto.js';
import { INITIALIZE, postMessage, responseJson } from './mcpClient.js';

const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 200_000;
const MAX_SCOPE_LENGTH = 500;

/** @typedef {import('./mcpClient.js').PublicRequest} PublicRequest */
/**
 * @typedef {{
 *   authorizationEndpoint: string,
 *   tokenEndpoint: string,
 *   registrationEndpoint: string,
 *   scope: string,
 * }} OAuthServer
 * @typedef {{clientId: string, clientSecret: string | null}} OAuthClient
 * @typedef {{accessToken: string, refreshToken: string | null, expiresAt: number | null}} OAuthTokens
 */

/** The authorization server refused, or answered with something unusable. */
export class OAuthError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'OAuthError';
  }
}

/** @param {number} bytes */
export function randomToken(bytes = 32) {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** @param {string} verifier */
export async function codeChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return bytesToBase64Url(new Uint8Array(digest));
}

/** @param {unknown} value */
function httpsUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} url
 * @param {PublicRequest} request
 * @returns {Promise<any>} The JSON document at `url`, or null.
 */
async function getJson(url, request) {
  try {
    const response = await request(url, {
      headers: { Accept: 'application/json' },
      timeoutMs: TIMEOUT_MS,
      maxResponseBytes: MAX_RESPONSE_BYTES,
    });
    return response.status === 200 ? responseJson(response) : null;
  } catch {
    return null;
  }
}

/**
 * A well-known document for `base`, whose path (when it has one) goes after
 * the well-known name, as RFC 8414 and RFC 9728 put it.
 *
 * @param {string} base @param {string} name
 */
function wellKnown(base, name) {
  const { origin, pathname } = new URL(base);
  return `${origin}/.well-known/${name}${pathname === '/' ? '' : pathname}`;
}

/** @param {string | null} header @param {string} name */
function challengeParameter(header, name) {
  return header?.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null;
}

/**
 * How a server wants to be signed in to:
 *   { auth: 'none' }           it answers without a sign-in
 *   { auth: 'oauth', oauth }   it offers OAuth that Cookie can register with
 *   { auth: 'token' }          it wants a sign-in Cookie cannot run, so a
 *                              token is pasted instead
 * Null when the server could not be reached at all.
 *
 * @param {string} url The MCP server's address.
 * @param {PublicRequest} [request]
 * @returns {Promise<{auth: 'none'} | {auth: 'token'} | {auth: 'oauth', oauth: OAuthServer} | null>}
 */
export async function discoverAuth(url, request = requestPublicHttps) {
  let probe;
  try {
    probe = await postMessage(url, INITIALIZE, { request });
  } catch {
    return null;
  }
  if (probe.status >= 200 && probe.status < 300) return { auth: 'none' };
  if (probe.status !== 401 && probe.status !== 403) return null;

  const challenge = probe.headers.get('www-authenticate');
  const resource =
    (await getJson(
      httpsUrl(challengeParameter(challenge, 'resource_metadata')) ??
        wellKnown(url, 'oauth-protected-resource'),
      request,
    )) ?? {};
  // A server that publishes no resource metadata is its own authorization
  // server, as the first MCP authorization spec had it.
  const issuer = httpsUrl(resource.authorization_servers?.[0]) ?? new URL(url).origin;
  const metadata =
    (await getJson(wellKnown(issuer, 'oauth-authorization-server'), request)) ??
    (await getJson(wellKnown(issuer, 'openid-configuration'), request));

  const authorizationEndpoint = httpsUrl(metadata?.authorization_endpoint);
  const tokenEndpoint = httpsUrl(metadata?.token_endpoint);
  const registrationEndpoint = httpsUrl(metadata?.registration_endpoint);
  const methods = metadata?.code_challenge_methods_supported;
  if (
    !authorizationEndpoint ||
    !tokenEndpoint ||
    !registrationEndpoint ||
    (Array.isArray(methods) && !methods.includes('S256'))
  ) {
    return { auth: 'token' };
  }
  const scopes = Array.isArray(resource.scopes_supported) ? resource.scopes_supported : [];
  const scope = (challengeParameter(challenge, 'scope') ?? scopes.join(' ')).slice(
    0,
    MAX_SCOPE_LENGTH,
  );
  return {
    auth: 'oauth',
    oauth: { authorizationEndpoint, tokenEndpoint, registrationEndpoint, scope },
  };
}

/**
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {string} body
 * @param {PublicRequest} request
 */
async function post(url, headers, body, request) {
  const response = await request(url, {
    method: 'POST',
    headers: { Accept: 'application/json', ...headers },
    body,
    timeoutMs: TIMEOUT_MS,
    maxResponseBytes: MAX_RESPONSE_BYTES,
  });
  return { status: response.status, json: responseJson(response) };
}

/**
 * Registers Cookie as a public client that signs people in at `redirectUri`.
 *
 * @param {OAuthServer} server
 * @param {string} redirectUri
 * @param {PublicRequest} [request]
 * @returns {Promise<OAuthClient>}
 */
export async function registerClient(server, redirectUri, request = requestPublicHttps) {
  const { status, json } = await post(
    server.registrationEndpoint,
    { 'Content-Type': 'application/json' },
    JSON.stringify({
      client_name: 'Cookie',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(server.scope ? { scope: server.scope } : {}),
    }),
    request,
  );
  if (status < 200 || status >= 300 || typeof json?.client_id !== 'string') {
    throw new OAuthError('The server did not register Cookie');
  }
  return {
    clientId: json.client_id,
    clientSecret: typeof json.client_secret === 'string' ? json.client_secret : null,
  };
}

/**
 * Where the person is sent to sign in.
 *
 * @param {OAuthServer} server
 * @param {{clientId: string, redirectUri: string, state: string, challenge: string, resource: string}} flow
 */
export function authorizationUrl(server, flow) {
  const url = new URL(server.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', flow.clientId);
  url.searchParams.set('redirect_uri', flow.redirectUri);
  url.searchParams.set('state', flow.state);
  url.searchParams.set('code_challenge', flow.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', flow.resource);
  if (server.scope) url.searchParams.set('scope', server.scope);
  return url.href;
}

/**
 * One request to the token endpoint.
 *
 * @param {string} tokenEndpoint
 * @param {OAuthClient} client
 * @param {Record<string, string>} grant
 * @param {Date} now
 * @param {PublicRequest} request
 * @returns {Promise<OAuthTokens>}
 */
async function requestTokens(tokenEndpoint, client, grant, now, request) {
  const form = new URLSearchParams({ ...grant, client_id: client.clientId });
  if (client.clientSecret) form.set('client_secret', client.clientSecret);
  const { status, json } = await post(
    tokenEndpoint,
    { 'Content-Type': 'application/x-www-form-urlencoded' },
    form.toString(),
    request,
  );
  if (status < 200 || status >= 300 || typeof json?.access_token !== 'string') {
    throw new OAuthError('The server did not issue a token');
  }
  const lifetime = Number(json.expires_in);
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : null,
    expiresAt: Number.isFinite(lifetime) && lifetime > 0 ? now.getTime() + lifetime * 1000 : null,
  };
}

/**
 * Trades the code a sign-in came back with for tokens.
 *
 * @param {{tokenEndpoint: string, client: OAuthClient, code: string, verifier: string, redirectUri: string, resource: string}} flow
 * @param {Date} now
 * @param {PublicRequest} [request]
 */
export function exchangeCode(flow, now, request = requestPublicHttps) {
  return requestTokens(
    flow.tokenEndpoint,
    flow.client,
    {
      grant_type: 'authorization_code',
      code: flow.code,
      code_verifier: flow.verifier,
      redirect_uri: flow.redirectUri,
      resource: flow.resource,
    },
    now,
    request,
  );
}

/**
 * A new access token from a refresh token. A server that sends no new
 * refresh token means the one it was given to stay in use.
 *
 * @param {{tokenEndpoint: string, client: OAuthClient, refreshToken: string, resource: string}} flow
 * @param {Date} now
 * @param {PublicRequest} [request]
 */
export async function refreshTokens(flow, now, request = requestPublicHttps) {
  const tokens = await requestTokens(
    flow.tokenEndpoint,
    flow.client,
    { grant_type: 'refresh_token', refresh_token: flow.refreshToken, resource: flow.resource },
    now,
    request,
  );
  return { ...tokens, refreshToken: tokens.refreshToken ?? flow.refreshToken };
}
