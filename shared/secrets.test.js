import { describe, expect, test, vi } from 'vitest';
import { resolveSecrets, withResolvedSecrets } from './secrets.js';

describe('shared/secrets', () => {
  test('returns env unchanged when no bindings are Secrets Store handles', async () => {
    const env = { OPENAI_API_KEY: 'sk-plain', OTHER: 'value' };
    const resolved = await resolveSecrets(env);
    expect(resolved).toBe(env);
  });

  test('resolves Secrets Store handles without mutating the original env', async () => {
    const openai = { get: vi.fn(async () => 'sk-store') };
    const meili = { get: vi.fn(async () => 'ms-store') };
    const env = {
      OPENAI_API_KEY: openai,
      MEILISEARCH_API_KEY: meili,
      SENTRY_DSN: 'https://dsn.example',
    };
    const resolved = await resolveSecrets(env);
    expect(resolved).not.toBe(env);
    expect(resolved).toEqual({
      OPENAI_API_KEY: 'sk-store',
      MEILISEARCH_API_KEY: 'ms-store',
      SENTRY_DSN: 'https://dsn.example',
    });
    expect(env.OPENAI_API_KEY).toBe(openai);
    expect(openai.get).toHaveBeenCalledOnce();
    expect(meili.get).toHaveBeenCalledOnce();
  });

  test('wraps every present handler and resolves secrets before invoking it', async () => {
    const seen = [];
    const worker = withResolvedSecrets(
      /** @type {Record<string, (...args: any[]) => any>} */ ({
        async fetch(_req, env) {
          seen.push(['fetch', env.OPENAI_API_KEY]);
          return new Response('ok');
        },
        async scheduled(_ctrl, env) {
          seen.push(['scheduled', env.HTTP_TRIGGER_TOKEN]);
        },
        async email(_msg, env) {
          seen.push(['email', env.MEILISEARCH_API_KEY]);
        },
        async queue(_batch, env) {
          seen.push(['queue', env.COOKIE_WEB_FLUSH_TOKEN]);
        },
      }),
    );
    const env = {
      OPENAI_API_KEY: { get: async () => 'o' },
      HTTP_TRIGGER_TOKEN: { get: async () => 'h' },
      MEILISEARCH_API_KEY: { get: async () => 'm' },
      COOKIE_WEB_FLUSH_TOKEN: { get: async () => 'c' },
    };
    await worker.fetch(new Request('https://example.com'), env, /** @type {any} */ ({}));
    await worker.scheduled(/** @type {any} */ ({}), env, /** @type {any} */ ({}));
    await worker.email(/** @type {any} */ ({}), env, /** @type {any} */ ({}));
    await worker.queue(/** @type {any} */ ({}), env, /** @type {any} */ ({}));
    expect(seen).toEqual([
      ['fetch', 'o'],
      ['scheduled', 'h'],
      ['email', 'm'],
      ['queue', 'c'],
    ]);
  });

  test('skips Secrets Store resolution on OPTIONS preflight requests', async () => {
    const get = vi.fn(async () => 'sk-store');
    const fetch = vi.fn(
      async (/** @type {any} */ _req, /** @type {any} */ _env, /** @type {any} */ _ctx) =>
        new Response(null, { status: 204 }),
    );
    const worker = withResolvedSecrets({ fetch });
    const env = { OPENAI_API_KEY: { get } };
    const response = await worker.fetch(
      new Request('https://example.com', { method: 'OPTIONS' }),
      env,
      /** @type {any} */ ({}),
    );
    expect(response.status).toBe(204);
    expect(get).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });
});
