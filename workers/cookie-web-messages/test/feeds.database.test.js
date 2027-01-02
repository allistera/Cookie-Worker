import { expectContract, expectContractResponse } from '../../../shared/test/contracts.js';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { insertUser } from '../../../test/database/fixtures.js';
import {
  createFeed,
  deleteFeed,
  listFeedItems,
  listFeeds,
  refreshDueFeeds,
  updateFeed,
  updateFeedItem,
} from '../src/feeds.js';

describe.skipIf(!hasTestDatabase())('RSS feeds on PostgreSQL', () => {
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  /** @type {Awaited<ReturnType<typeof createMigratedDatabase>>} */
  let db;
  /** @type {import('postgres').Sql} */
  let sql;

  beforeAll(async () => {
    db = await createMigratedDatabase('rss feeds');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    await insertUser(sql, { id: owner });
    await insertUser(sql, { id: other });
  });

  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  const rss = (publishedIso) => `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <title>Engineering Log</title>
      <link>https://eng.example/</link>
      <item>
        <title>Today's post</title>
        <link>https://eng.example/today</link>
        <guid>post-today</guid>
        <pubDate>${new Date(publishedIso).toUTCString()}</pubDate>
        <description><![CDATA[<p>Body copy</p>]]></description>
      </item>
    </channel></rss>`;

  it('stores a followed feed, isolates users, marks items done, and cascades delete', async () => {
    const now = new Date().toISOString();
    const fetchHttps = async () => ({
      status: 200,
      headers: new Headers(),
      url: 'https://eng.example/feed.xml',
      body: new TextEncoder().encode(rss(now)),
      truncated: false,
    });

    const created = await createFeed(
      sql,
      owner,
      { url: 'https://eng.example/feed.xml' },
      { fetchHttps },
    );
    await expectContractResponse('messages.feeds.create', created);
    expect(created.status).toBe(201);
    const { feed } = await created.json();
    await expectContractResponse(
      'messages.feeds.update',
      await updateFeed(sql, owner, { id: feed.id, title: 'Reading' }),
    );

    expect((await (await listFeeds(sql, other)).json()).feeds).toHaveLength(0);

    const since = new Date(Date.now() - 3_600_000).toISOString();
    const listed = await (await listFeedItems(sql, owner, new URLSearchParams({ since }))).json();
    expectContract('messages.feedItems', listed);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].title).toBe("Today's post");

    const done = await (
      await updateFeedItem(sql, owner, { id: listed.items[0].id, isDone: true })
    ).json();
    expectContract('messages.feedItems.update', done);
    expect(done.item.isDone).toBe(true);
    expect(done.item.isRead).toBe(true);

    expect((await deleteFeed(sql, other, feed.id)).status).toBe(204);
    expect((await (await listFeeds(sql, owner)).json()).feeds).toHaveLength(1);

    expect((await deleteFeed(sql, owner, feed.id)).status).toBe(204);
    expect(
      (await (await listFeedItems(sql, owner, new URLSearchParams({ since }))).json()).items,
    ).toHaveLength(0);
  });

  describe('scheduled refresh', () => {
    const env = () => /** @type {any} */ ({ HYPERDRIVE: { connectionString: db.url } });

    /** @param {string} prefix @param {number} count @param {number} minutesAgo */
    const follow = (prefix, count, minutesAgo) => sql`
      INSERT INTO rss_feeds (user_id, url, title, last_fetched_at)
      SELECT ${other}, 'https://' || ${prefix} || n || '.example/feed.xml', 'Feed ' || n,
             now() - make_interval(mins => ${minutesAgo})
      FROM generate_series(1, ${count}::int) AS n
    `;
    /** @param {(url: string) => void} [onFetch] */
    const fetcher = (onFetch) =>
      vi.fn(async (/** @type {string | URL} */ url) => {
        onFetch?.(String(url));
        return {
          status: 200,
          headers: new Headers(),
          url: String(url),
          body: new TextEncoder().encode(rss(new Date().toISOString())),
          truncated: false,
        };
      });

    beforeEach(async () => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await sql`DELETE FROM rss_feeds`;
    });

    it('refreshes every due feed in one run, five at a time', async () => {
      // Fetched during the last half-hourly run, a little after it began.
      await follow('due', 100, 29);
      await follow('fresh', 3, 10);
      let running = 0;
      let most = 0;
      const answer = fetcher();
      const fetchHttps = vi.fn(async (/** @type {string | URL} */ url) => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running -= 1;
        return answer(url);
      });

      await expect(refreshDueFeeds(env(), { fetchHttps })).resolves.toEqual({
        attempted: 100,
        succeeded: 100,
        failed: 0,
      });
      expect(most).toBe(5);
      expect(fetchHttps.mock.calls.some(([url]) => String(url).includes('fresh'))).toBe(false);
      await expect(refreshDueFeeds(env(), { fetchHttps })).resolves.toMatchObject({ attempted: 0 });
    });

    it('starts no more feeds once its time is up, and leaves the rest due', async () => {
      await follow('slow', 12, 60);
      let clock = 0;
      const fetchHttps = fetcher(() => {
        clock += 3 * 60_000;
      });

      const first = await refreshDueFeeds(env(), { fetchHttps, now: () => clock });
      expect(first.attempted).toBeGreaterThan(0);
      expect(first.attempted).toBeLessThan(12);

      const rest = await refreshDueFeeds(env(), { fetchHttps: fetcher() });
      expect(rest.attempted).toBe(12 - first.attempted);
    });
  });
});
