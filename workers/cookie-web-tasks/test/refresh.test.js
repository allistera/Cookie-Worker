import { expectContractResponse } from '../../../shared/test/contracts.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FETCH_TIMEOUT_MS } from '../../../shared/fetch.js';
import { DIGEST_TIMEOUT_MS } from '../../data-enricher/src/digest.js';
import { NEWS_TIMEOUT_MS } from '../../data-enricher/src/news.js';
import {
  EnricherNotConfiguredError,
  postNewsPicksRefresh,
  postRefresh,
  TIMEOUT_MS,
  triggerDigestRebuild,
} from '../src/refresh.js';
import { createMockSql } from './helpers.js';

// A service-binding Fetcher stub; the token is unchanged.
const enricherFetch = vi.fn();
const ENRICHER = /** @type {any} */ ({ fetch: (...args) => enricherFetch(...args) });
const TOKEN = 'trigger-secret';
const USER_ID = '11111111-1111-1111-1111-111111111111';

beforeEach(() => {
  enricherFetch.mockReset().mockResolvedValue({ ok: true, status: 200 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('triggerDigestRebuild', () => {
  it('marks a scheduled run, so the enricher keeps a news round-up already built today', async () => {
    await triggerDigestRebuild(ENRICHER, TOKEN, { scheduled: true });

    const [url] = enricherFetch.mock.calls[0];
    expect(url.toString()).toBe('https://data-enricher/run?phase=today&scheduled=1');
  });

  it('asks the Worker for both AI Today cards, with the bearer secret', async () => {
    const signal = new AbortController().signal;
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);
    await triggerDigestRebuild(ENRICHER, TOKEN);

    const [url, init] = enricherFetch.mock.calls[0];
    expect(url.toString()).toBe('https://data-enricher/run?phase=today');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(timeoutSpy).toHaveBeenCalledWith(TIMEOUT_MS);
    expect(TIMEOUT_MS).toBeGreaterThan(
      2 * DIGEST_TIMEOUT_MS + 500 + FETCH_TIMEOUT_MS + NEWS_TIMEOUT_MS,
    );
    expect(init.signal).toBe(signal);
  });

  it('throws a typed error when the trigger is not configured', async () => {
    await expect(triggerDigestRebuild(undefined, undefined)).rejects.toBeInstanceOf(
      EnricherNotConfiguredError,
    );
    expect(enricherFetch).not.toHaveBeenCalled();
  });

  it('throws when the Worker rejects the trigger', async () => {
    enricherFetch.mockResolvedValue(new Response(null, { status: 401 }));
    await expect(triggerDigestRebuild(ENRICHER, TOKEN)).rejects.toThrow('Enricher responded 401');
  });
});

describe('postRefresh', () => {
  it('returns 200 once the digest has been rebuilt', async () => {
    const sql = createMockSql([[{ allowed: true }]]);
    const response = await postRefresh(sql, USER_ID, ENRICHER, TOKEN);
    expect(response.status).toBe(200);
    await expectContractResponse('tasks.refresh', response);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('returns 501 when no enricher is wired up', async () => {
    const sql = createMockSql([[{ allowed: true }]]);
    const response = await postRefresh(sql, USER_ID, undefined, undefined);
    expect(response.status).toBe(501);
    expect((await response.json()).error).toMatch(/not configured/);
  });

  it('returns 502 when the Worker fails', async () => {
    enricherFetch.mockResolvedValue(new Response(null, { status: 500 }));
    const sql = createMockSql([[{ allowed: true }]]);
    const response = await postRefresh(sql, USER_ID, ENRICHER, TOKEN);
    expect(response.status).toBe(502);
    expect(JSON.stringify(await response.json())).not.toContain('500');
  });

  it('returns 503 when the rate-limit check itself fails', async () => {
    const sql = /** @type {any} */ (vi.fn(() => Promise.reject(new Error('connection reset'))));
    const response = await postRefresh(sql, USER_ID, ENRICHER, TOKEN);
    expect(response.status).toBe(503);
    expect(enricherFetch).not.toHaveBeenCalled();
  });

  it('429s when the caller is rate-limited', async () => {
    const sql = createMockSql([[{ allowed: false }]]);
    const response = await postRefresh(sql, USER_ID, ENRICHER, TOKEN);
    expect(response.status).toBe(429);
    expect(enricherFetch).not.toHaveBeenCalled();
  });
});

describe('postNewsPicksRefresh', () => {
  const allowed = () => createMockSql([[{ allowed: true }]]);

  it('runs the picks and reports what they found', async () => {
    enricherFetch.mockResolvedValue(
      Response.json({
        status: 'ok',
        phase: 'news_picks',
        stories: 8,
        failedSources: ['LWN'],
        summariesFailed: true,
      }),
    );
    const response = await postNewsPicksRefresh(allowed(), USER_ID, ENRICHER, TOKEN);
    expect(response.status).toBe(200);
    await expectContractResponse('tasks.newsRefresh', response);
    expect(await response.json()).toEqual({
      stories: 8,
      failedSources: ['LWN'],
      summariesFailed: true,
    });
    const [url, init] = enricherFetch.mock.calls[0];
    expect(url.toString()).toBe('https://data-enricher/run?phase=news_picks');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it.each(['sources', 'scoring'])('passes the reason on: %s', async (reason) => {
    enricherFetch.mockResolvedValue(Response.json({ status: 'failed', reason }, { status: 500 }));
    const response = await postNewsPicksRefresh(allowed(), USER_ID, ENRICHER, TOKEN);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Failed to refresh', reason });
  });

  it.each([
    ['a page that is not JSON', () => new Response('<h1>1101</h1>', { status: 500 })],
    ['a reason it does not know', () => Response.json({ reason: 'x' }, { status: 500 })],
  ])('calls the reason unknown for %s', async (_label, reply) => {
    enricherFetch.mockResolvedValue(reply());
    const response = await postNewsPicksRefresh(allowed(), USER_ID, ENRICHER, TOKEN);
    expect(response.status).toBe(502);
    expect((await response.json()).reason).toBe('unknown');
  });

  it('gives up before the automation’s own 3 minute limit, and says so', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    enricherFetch.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    const response = await postNewsPicksRefresh(allowed(), USER_ID, ENRICHER, TOKEN);
    expect(timeout.mock.calls[0][0]).toBeLessThan(180_000);
    expect(response.status).toBe(502);
    expect((await response.json()).reason).toBe('timeout');
  });

  it('shares the refresh rate limit', async () => {
    const sql = createMockSql([[{ allowed: false }]]);
    const response = await postNewsPicksRefresh(sql, USER_ID, ENRICHER, TOKEN);
    expect(response.status).toBe(429);
    expect(sql.calls[0].values).toEqual(expect.arrayContaining([USER_ID, 'enricher']));
    expect(enricherFetch).not.toHaveBeenCalled();
  });

  it('returns 501 when no enricher is wired up', async () => {
    const response = await postNewsPicksRefresh(allowed(), USER_ID, undefined, undefined);
    expect(response.status).toBe(501);
  });
});
