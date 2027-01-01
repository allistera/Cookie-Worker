import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// The phases are stubbed at the module boundary so the routing can be asserted
// without a database or OpenAI.
vi.mock('postgres', () => ({
  default: () => {
    const sql = () => Promise.resolve([]);
    sql.end = vi.fn(async () => undefined);
    return sql;
  },
}));
vi.mock('../../../shared/commitments.js', () => ({
  scanCommitments: vi.fn(async () => ({ checked: 0, more: false })),
}));
vi.mock('../src/digest.js', () => ({
  fetchDigestMessages: vi.fn(async () => [{ id: 'msg-1' }]),
  buildDigest: vi.fn(async () => ({
    overview: 'o',
    topics: [],
    noise: { count: 1, categories: [{ category: 'automated', count: 1 }] },
  })),
  DIGEST_KIND: 'daily_digest',
  DIGEST_PROMPT_VERSION: 'email-triage-v3',
  TRIAGE_POLICY_SOURCE: 'ericporres/email-triage-plugin',
}));
vi.mock('../src/news.js', () => ({
  buildNews: vi.fn(async () => ({ sections: [{ title: 'GitHub', items: [{ url: 'u' }] }] })),
  NEWS_KIND: 'daily_news',
  NEWS_PROMPT_VERSION: 'daily-news-v1',
}));
vi.mock('../src/picks.js', () => ({
  buildPicks: vi.fn(async () => ({
    items: [{ title: 'T' }],
    failed: ['GitHub Blog'],
    summariesFailed: true,
  })),
}));
vi.mock('../src/store.js', () => ({
  lookupUserId: vi.fn(async () => 'user-1'),
  fetchEnrichmentSettings: vi.fn(async () => ({
    model: 'gpt-6-luna',
    schedule: {
      enabled: true,
      days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      startHour: 9,
      endHour: 19,
      intervalHours: 1,
      timezone: 'Europe/London',
    },
  })),
  storeDigest: vi.fn(async () => 'digest-1'),
  storeNews: vi.fn(async () => 'news-1'),
  storePicks: vi.fn(async () => 'picks-1'),
  fetchInterests: vi.fn(async () => []),
  fetchNewsLinks: vi.fn(async () => []),
  fetchGithubPersonalisation: vi.fn(async () => false),
  hasNewsForUkToday: vi.fn(async () => false),
}));

import worker, { runDigestOnly } from '../src/worker.js';
import { scanCommitments } from '../../../shared/commitments.js';
import { buildDigest } from '../src/digest.js';
import { buildNews } from '../src/news.js';
import { PicksError } from '../src/pick-sources.js';
import { buildPicks } from '../src/picks.js';
import {
  fetchInterests,
  fetchNewsLinks,
  hasNewsForUkToday,
  lookupUserId,
  storeDigest,
  storeNews,
  storePicks,
} from '../src/store.js';

const TOKEN = 'test-trigger-token';
const env = /** @type {any} */ ({
  HTTP_TRIGGER_TOKEN: TOKEN,
  HYPERDRIVE: { connectionString: 'postgres://stub' },
  OWNER_EMAIL: 'owner@example.com',
  OPENAI_API_KEY: 'key',
  AI_MODEL: 'gpt-6.1-terra',
});
// The default export is Sentry-wrapped and flushes through ctx.waitUntil.
const ctx = /** @type {any} */ ({ waitUntil: () => undefined });

function run(query = '') {
  return worker.fetch(
    new Request(`https://data-enricher.example.workers.dev/run${query}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
    }),
    env,
    ctx,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('POST /run phase routing', () => {
  test('runs inbox triage and news generation when no phase is given', async () => {
    const response = await run();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'ok', phase: 'all' });
    expect(storeDigest).toHaveBeenCalled();
    expect(storeNews).toHaveBeenCalled();
    expect(buildNews).toHaveBeenCalled();
    expect(buildDigest).toHaveBeenCalledWith(expect.anything(), 'key', 'gpt-6-luna');
  });

  // The refresh button must not re-analyse ten emails.
  test('runs only inbox triage for the legacy ?phase=digest name', async () => {
    const response = await run('?phase=digest');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'ok', phase: 'digest' });
    expect(buildDigest).toHaveBeenCalled();
    expect(storeDigest).toHaveBeenCalled();
    expect(buildNews).not.toHaveBeenCalled();
    expect(scanCommitments).not.toHaveBeenCalled();
  });

  test('rebuilds inbox triage and news for ?phase=today', async () => {
    const response = await run('?phase=today');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'ok', phase: 'today' });
    expect(storeDigest).toHaveBeenCalled();
    expect(storeNews).toHaveBeenCalled();
    expect(buildNews).toHaveBeenCalled();
  });

  test('rejects an unknown phase without running anything', async () => {
    const response = await run('?phase=news');

    expect(response.status).toBe(400);
    expect(storeDigest).not.toHaveBeenCalled();
  });

  // The socket to Hyperdrive dropped under the owner lookup on the Sep 9
  // cron and failed the whole run (Sentry COOKIE-WEB-13). The reads that
  // gate a run are idempotent, so they get a fresh connection and another go.
  test('retries the gating reads on a dropped Hyperdrive connection', async () => {
    vi.useFakeTimers();
    vi.mocked(lookupUserId).mockRejectedValueOnce(
      Object.assign(new Error('write CONNECTION_CLOSED x.hyperdrive.local:5432'), {
        code: 'CONNECTION_CLOSED',
      }),
    );

    const enrichment = runDigestOnly(env);
    await vi.advanceTimersByTimeAsync(1000);
    await enrichment;

    expect(lookupUserId).toHaveBeenCalledTimes(2);
    expect(storeDigest).toHaveBeenCalled();
  });

  // Triage and news are stored after minutes of OpenAI calls; a dropped
  // socket then must not throw the whole build away.
  test('retries a store on a fresh client when the connection drops', async () => {
    vi.useFakeTimers();
    vi.mocked(storeDigest).mockRejectedValueOnce(
      Object.assign(new Error('Network connection lost.'), { code: 'CONNECTION_CLOSED' }),
    );

    const enrichment = runDigestOnly(env);
    await vi.advanceTimersByTimeAsync(1000);
    await enrichment;

    expect(storeDigest).toHaveBeenCalledTimes(2);
    expect(vi.mocked(storeDigest).mock.calls[1][0]).not.toBe(
      vi.mocked(storeDigest).mock.calls[0][0],
    );
  });

  test('never replaces the news card with an empty round-up', async () => {
    vi.mocked(buildNews).mockResolvedValueOnce({ sections: [] });

    const response = await run('?phase=today');

    expect(response.status).toBe(200);
    expect(buildNews).toHaveBeenCalled();
    expect(storeNews).not.toHaveBeenCalled();
  });

  // The refresh button is an explicit request for a new card.
  test('rebuilds news on a manual refresh even when today is already built', async () => {
    vi.mocked(hasNewsForUkToday).mockResolvedValue(true);

    await run('?phase=today');

    expect(buildNews).toHaveBeenCalled();
    expect(storeNews).toHaveBeenCalled();
    vi.mocked(hasNewsForUkToday).mockResolvedValue(false);
  });

  test('reports a generic failure when a phase throws', async () => {
    vi.mocked(buildDigest).mockRejectedValueOnce(new Error('openai exploded'));

    const response = await run('?phase=digest');

    expect(response.status).toBe(500);
    // The body must not leak the underlying error.
    await expect(response.json()).resolves.toEqual({ status: 'failed' });
  });

  // A refresh waits for the slower phase, not for both in turn.
  test('builds the news while triage is still running', async () => {
    let finishTriage = () => {};
    vi.mocked(buildDigest).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishTriage = () =>
            resolve(
              /** @type {any} */ ({
                overview: '',
                topics: [],
                noise: { count: 0, categories: [] },
              }),
            );
        }),
    );

    const pending = run('?phase=today');
    await vi.waitFor(() => expect(storeNews).toHaveBeenCalled());
    expect(storeDigest).not.toHaveBeenCalled();
    finishTriage();

    expect((await pending).status).toBe(200);
    expect(storeDigest).toHaveBeenCalled();
  });

  test('a failed triage does not stop the news round-up', async () => {
    vi.mocked(buildDigest).mockRejectedValueOnce(new Error('openai exploded'));

    const response = await run('?phase=today');

    expect(response.status).toBe(500);
    expect(storeDigest).not.toHaveBeenCalled();
    expect(storeNews).toHaveBeenCalled();
  });
});

describe('news picks', () => {
  test('runs news picks alone', async () => {
    vi.mocked(fetchInterests).mockResolvedValueOnce(['Rust', /** @type {any} */ (7)]);
    vi.mocked(fetchNewsLinks).mockResolvedValueOnce(['https://a.example']);

    const response = await run('?phase=news_picks');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: 'ok',
      phase: 'news_picks',
      stories: 1,
      failedSources: ['GitHub Blog'],
      summariesFailed: true,
    });
    expect(buildPicks).toHaveBeenCalledWith({
      interests: ['Rust'],
      shown: ['https://a.example'],
      apiKey: 'key',
      model: 'gpt-6-luna',
      now: expect.any(Date),
    });
    expect(storePicks).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      [{ title: 'T' }],
      'gpt-6-luna',
    );
    expect(buildDigest).not.toHaveBeenCalled();
    expect(buildNews).not.toHaveBeenCalled();
    expect(scanCommitments).not.toHaveBeenCalled();
  });

  test('stores an empty list when nothing was worth picking', async () => {
    vi.mocked(buildPicks).mockResolvedValueOnce({ items: [], failed: [], summariesFailed: false });

    const response = await run('?phase=news_picks');

    await expect(response.json()).resolves.toMatchObject({ status: 'ok', stories: 0 });
    expect(storePicks).toHaveBeenCalledWith(expect.anything(), 'user-1', [], 'gpt-6-luna');
  });

  test.each([
    [new PicksError('sources'), 'sources'],
    [new PicksError('scoring', new Error('key sk-secret refused')), 'scoring'],
    [new Error('postgres://user:secret@host failed'), 'unknown'],
  ])('says which step failed without the error’s own text', async (error, reason) => {
    vi.mocked(buildPicks).mockRejectedValueOnce(error);

    const response = await run('?phase=news_picks');

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ status: 'failed', reason });
    expect(storePicks).not.toHaveBeenCalled();
  });

  test.each(['', '?phase=today', '?phase=today&scheduled=1', '?phase=digest'])(
    'a run of "%s" never builds picks',
    async (query) => {
      await run(query);
      expect(buildPicks).not.toHaveBeenCalled();
    },
  );
});

// The schedule is the AI Today automation in cookie-web-automations; its
// runs arrive as ?phase=today&scheduled=1.
describe('a scheduled run', () => {
  test('rebuilds the triage and builds the day’s first news round-up', async () => {
    const response = await run('?phase=today&scheduled=1');

    expect(response.status).toBe(200);
    expect(storeDigest).toHaveBeenCalled();
    expect(buildNews).toHaveBeenCalled();
    expect(storeNews).toHaveBeenCalled();
  });

  test('checks the owner’s commitments and isolates a failed scan from AI Today', async () => {
    vi.mocked(scanCommitments).mockRejectedValueOnce(new Error('Scan unavailable'));
    const response = await run('?phase=today&scheduled=1');
    expect(response.status).toBe(200);
    expect(scanCommitments).toHaveBeenCalledWith(expect.anything(), 'user-1', 'key', 'gpt-6-luna');
    expect(storeDigest).toHaveBeenCalled();
  });

  // News sources cover the previous UK day, so an hourly rebuild only
  // re-spends OpenAI calls on the same card.
  test('builds news once per UK day', async () => {
    vi.mocked(hasNewsForUkToday).mockResolvedValueOnce(true);

    await run('?phase=today&scheduled=1');

    expect(hasNewsForUkToday).toHaveBeenCalledWith(expect.anything(), 'user-1');
    expect(storeDigest).toHaveBeenCalled();
    expect(buildNews).not.toHaveBeenCalled();
    expect(storeNews).not.toHaveBeenCalled();
  });

  test('runs whatever the hour: the schedule is no longer judged here', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-06T02:00:00Z'));
    try {
      const response = await run('?phase=today&scheduled=1');

      expect(response.status).toBe(200);
      expect(buildDigest).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('has no cron handler of its own', () => {
    expect(/** @type {any} */ (worker).scheduled).toBeUndefined();
  });
});

// COOKIE-WEB-1D: a run spends minutes on OpenAI calls, by which time its own
// connection can have dropped.
describe('stale connections and reporting', () => {
  test('retries the news reads on a fresh client when the socket has dropped', async () => {
    vi.mocked(fetchInterests).mockRejectedValueOnce(
      Object.assign(new Error('write CONNECTION_CLOSED hyperdrive.local:5432'), {
        code: 'CONNECTION_CLOSED',
      }),
    );

    expect((await run('?phase=today&scheduled=1')).status).toBe(200);

    expect(fetchInterests).toHaveBeenCalledTimes(2);
    expect(buildNews).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-6-luna' }));
    expect(storeNews).toHaveBeenCalled();
  });

  test('a scheduled run with a failed phase answers 500 and still stores the other', async () => {
    vi.mocked(buildNews).mockRejectedValueOnce(new Error('news down'));

    const response = await run('?phase=today&scheduled=1');

    expect(response.status).toBe(500);
    expect(storeDigest).toHaveBeenCalled();
  });
});
