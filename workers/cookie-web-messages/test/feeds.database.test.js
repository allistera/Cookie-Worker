import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, hasTestDatabase } from '../../../test/database/index.js';
import { insertUser } from '../../../test/database/fixtures.js';
import { createFeed, deleteFeed, listFeedItems, listFeeds, updateFeedItem } from '../src/feeds.js';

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
    expect(created.status).toBe(201);
    const { feed } = await created.json();

    expect((await (await listFeeds(sql, other)).json()).feeds).toHaveLength(0);

    const since = new Date(Date.now() - 3_600_000).toISOString();
    const listed = await (await listFeedItems(sql, owner, new URLSearchParams({ since }))).json();
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].title).toBe("Today's post");

    const done = await (
      await updateFeedItem(sql, owner, { id: listed.items[0].id, isDone: true })
    ).json();
    expect(done.item.isDone).toBe(true);
    expect(done.item.isRead).toBe(true);

    expect((await deleteFeed(sql, other, feed.id)).status).toBe(204);
    expect((await (await listFeeds(sql, owner)).json()).feeds).toHaveLength(1);

    expect((await deleteFeed(sql, owner, feed.id)).status).toBe(204);
    expect(
      (await (await listFeedItems(sql, owner, new URLSearchParams({ since }))).json()).items,
    ).toHaveLength(0);
  });
});
