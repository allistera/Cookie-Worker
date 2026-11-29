import { describe, expect, test } from 'vitest';
import {
  authorizationUrl,
  codeChallenge,
  discoverAuth,
  exchangeCode,
  OAuthError,
  refreshTokens,
  registerClient,
} from '../src/mcpOauth.js';
import { createMcpServer, createPublicRequest, MCP_URL, OAUTH_ENDPOINTS } from './helpers.js';

const SERVER = {
  authorizationEndpoint: OAUTH_ENDPOINTS.authorization_endpoint,
  tokenEndpoint: OAUTH_ENDPOINTS.token_endpoint,
  registrationEndpoint: OAUTH_ENDPOINTS.registration_endpoint,
  scope: 'data:read_write',
};
const REDIRECT = 'https://mail.infinitywave.online/automations/connection';
const NOW = new Date('2026-11-29T12:00:00Z');

describe('discoverAuth', () => {
  test('finds the authorization server a 401 points at', async () => {
    const { request } = createMcpServer();
    await expect(discoverAuth(MCP_URL, request)).resolves.toEqual({ auth: 'oauth', oauth: SERVER });
  });

  test('falls back to a token when Cookie cannot register, or PKCE is not offered', async () => {
    const withoutRegistration = { ...OAUTH_ENDPOINTS, registration_endpoint: undefined };
    const plainOnly = { ...OAUTH_ENDPOINTS, code_challenge_methods_supported: ['plain'] };
    for (const metadata of [withoutRegistration, plainOnly, null]) {
      const { request } = createMcpServer({ metadata });
      await expect(discoverAuth(MCP_URL, request)).resolves.toEqual({ auth: 'token' });
    }
  });

  test('refuses an endpoint that is not https', async () => {
    const { request } = createMcpServer({
      metadata: { ...OAUTH_ENDPOINTS, token_endpoint: 'http://todoist.com/oauth/access_token' },
    });
    await expect(discoverAuth(MCP_URL, request)).resolves.toEqual({ auth: 'token' });
  });

  test('says a server needs no sign-in when it answers without one', async () => {
    const { request } = createPublicRequest(() => ({ json: { id: 1, result: {} } }));
    await expect(discoverAuth(MCP_URL, request)).resolves.toEqual({ auth: 'none' });
  });

  test('answers null for a server that is down or unreachable', async () => {
    const down = createPublicRequest(() => ({ status: 503, json: {} }));
    await expect(discoverAuth(MCP_URL, down.request)).resolves.toBeNull();
    const unreachable = createPublicRequest(() => {
      throw new Error('blocked');
    });
    await expect(discoverAuth(MCP_URL, unreachable.request)).resolves.toBeNull();
  });
});

describe('the authorization code flow', () => {
  test('registers Cookie as a public client for the redirect address', async () => {
    const { request, requests } = createMcpServer();

    await expect(registerClient(SERVER, REDIRECT, request)).resolves.toEqual({
      clientId: 'client-1',
      clientSecret: null,
    });
    expect(requests[0].body).toMatchObject({
      client_name: 'Cookie',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
    });
  });

  test('says so when registration is refused', async () => {
    const { request } = createPublicRequest(() => ({ status: 400, json: { error: 'invalid' } }));
    await expect(registerClient(SERVER, REDIRECT, request)).rejects.toBeInstanceOf(OAuthError);
  });

  test('sends the person to sign in with PKCE, the state and the resource', async () => {
    const challenge = await codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
    // RFC 7636's own example pair.
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');

    const url = new URL(
      authorizationUrl(SERVER, {
        clientId: 'client-1',
        redirectUri: REDIRECT,
        state: 'state-1',
        challenge,
        resource: MCP_URL,
      }),
    );
    expect(url.origin + url.pathname).toBe(SERVER.authorizationEndpoint);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: REDIRECT,
      state: 'state-1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: MCP_URL,
      scope: 'data:read_write',
    });
  });

  test('trades the code and its verifier for tokens with an expiry', async () => {
    const { request, requests } = createMcpServer();

    const tokens = await exchangeCode(
      {
        tokenEndpoint: SERVER.tokenEndpoint,
        client: { clientId: 'client-1', clientSecret: 'shh' },
        code: 'code-1',
        verifier: 'verifier-1',
        redirectUri: REDIRECT,
        resource: MCP_URL,
      },
      NOW,
      request,
    );

    expect(tokens).toEqual({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: NOW.getTime() + 3600_000,
    });
    expect(requests[0].body).toEqual({
      grant_type: 'authorization_code',
      code: 'code-1',
      code_verifier: 'verifier-1',
      redirect_uri: REDIRECT,
      resource: MCP_URL,
      client_id: 'client-1',
      client_secret: 'shh',
    });
  });

  test('keeps the refresh token when a refresh sends no new one', async () => {
    const { request } = createMcpServer({ tokens: () => ({ json: { access_token: 'access-2' } }) });

    const tokens = await refreshTokens(
      {
        tokenEndpoint: SERVER.tokenEndpoint,
        client: { clientId: 'client-1', clientSecret: null },
        refreshToken: 'refresh-1',
        resource: MCP_URL,
      },
      NOW,
      request,
    );

    expect(tokens).toEqual({ accessToken: 'access-2', refreshToken: 'refresh-1', expiresAt: null });
  });

  test('says so when no token is issued', async () => {
    const { request } = createMcpServer({
      tokens: () => ({ status: 400, json: { error: 'invalid_grant' } }),
    });
    await expect(
      refreshTokens(
        {
          tokenEndpoint: SERVER.tokenEndpoint,
          client: { clientId: 'client-1', clientSecret: null },
          refreshToken: 'gone',
          resource: MCP_URL,
        },
        NOW,
        request,
      ),
    ).rejects.toBeInstanceOf(OAuthError);
  });
});
