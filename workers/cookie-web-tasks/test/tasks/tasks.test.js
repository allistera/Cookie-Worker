import { describe, expect, it, vi } from 'vitest';
import {
  buildDigest,
  buildLiveCodes,
  buildLiveMail,
  buildNews,
  deleteOwnedTask,
  digestMessageIds,
  fetchLatestSummaries,
  fetchLiveCodeCandidates,
  fetchLiveMail,
  fetchMessageStates,
  fetchOwnedTask,
  fetchTasks,
  getTasks,
  postTasks,
  updateTaskDueDate,
} from '../../src/tasks/tasks.js';
import { createMockSql } from '../helpers.js';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';
const USER_ID = '99999999-9999-9999-9999-999999999999';
const TASK_ID = '44444444-4444-4444-8444-444444444444';

function digestRow(
  topics,
  summary = 'One reply needs you and one message is worth reviewing.',
  noise,
) {
  return { summary, raw: { topics, noise }, created_at: '2026-08-03T05:00:00.000Z' };
}

/** @template T @param {T} value @returns {NonNullable<T>} */
function nonNull(value) {
  if (value === null || value === undefined) throw new Error('expected a non-null value');
  return /** @type {NonNullable<T>} */ (value);
}

describe('fetchTasks', () => {
  it('unions gathered email tasks with built-in task_items, most-pressing first', () => {
    const sql = createMockSql();
    fetchTasks(sql, USER_ID, null);

    expect(sql.calls[0].text).toContain('FROM tasks t');
    expect(sql.calls[0].text).toContain(
      'LEFT JOIN messages m ON m.id = t.message_id AND m.user_id = t.user_id',
    );
    expect(sql.calls[0].text).toContain("t.source = 'email'");
    expect(sql.calls[0].text).toContain('m.from_address AS reply_to');
    expect(sql.calls[0].text).toContain('m.subject AS message_subject');
    expect(sql.calls[0].text).toContain('UNION ALL');
    expect(sql.calls[0].text).toContain('FROM task_items t');
    expect(sql.calls[0].text).toContain("'task' AS source");
    expect(sql.calls[0].text).toContain('t.parent_id IS NULL');
    expect(sql.calls[0].text).toContain('t.completed_at IS NULL');
    expect(sql.calls[0].text).toContain(
      'ORDER BY due_date ASC NULLS LAST, priority DESC NULLS LAST, created_at DESC',
    );
  });

  it('scopes the gathered branch to due today or overdue, falling back to CURRENT_DATE', () => {
    const sql = createMockSql();
    fetchTasks(sql, USER_ID, null);
    expect(sql.calls[0].text).toContain('t.due_date IS NULL OR t.due_date <= COALESCE(');
    expect(sql.calls[0].text).toContain('::date, CURRENT_DATE)');
  });

  it('passes a supplied date through to both branches', () => {
    const sql = createMockSql();
    fetchTasks(sql, USER_ID, '2026-08-25');
    expect(sql.calls[0].values).toContain('2026-08-25');
  });

  // Marking the source email Done means the work is handled, so its extracted
  // action item should not keep asking for attention.
  it('drops a gathered task whose source email is done or held', () => {
    const sql = createMockSql();
    fetchTasks(sql, USER_ID, null);
    expect(sql.calls[0].text).toContain(
      "t.message_id IS NULL OR (NOT m.is_archived AND m.screening_status = 'allowed')",
    );
  });

  it('excludes a task_item with no due date, and one already completed', () => {
    const sql = createMockSql();
    fetchTasks(sql, USER_ID, null);
    expect(sql.calls[0].text).toContain("t.kind = 'task'");
    expect(sql.calls[0].text).toContain('t.due_date <= COALESCE(');
    expect(sql.calls[0].text).toContain('t.completed_at IS NULL');
    expect(sql.calls[0].text).toContain("to_char(t.due_time, 'HH24:MI') AS due_time");
    expect(sql.calls[0].text).toContain('t.duration_minutes');
  });

  // postgres.js parses OID 1082 (date) with `new Date(x)`, so an unqualified
  // due_date leaves GET /tasks as "2026-09-01T00:00:00.000Z" once JSON has had
  // it. iOS parseISODate requires three integer parts split on `-`.
  it('renders due_date to YYYY-MM-DD text on both branches', () => {
    const sql = createMockSql();
    fetchTasks(sql, USER_ID, null);
    expect(sql.calls[0].text).toContain(`to_char(t.due_date, 'YYYY-MM-DD') AS due_date`);
    expect(sql.calls[0].text).not.toMatch(/t\.description, t\.due_date/);
  });
});

describe('live signals', () => {
  it('queries recent unread non-spam mail for live OTP codes even before AI enrichment finishes', () => {
    const sql = createMockSql();
    fetchLiveCodeCandidates(sql, USER_ID);
    const query = sql.calls[0].text;
    expect(query).toContain('m.is_unread');
    expect(query).toContain('NOT m.is_deleted');
    expect(query).toContain('NOT m.is_archived');
    expect(query).toContain('NOT m.is_sent');
    expect(query).toContain("m.screening_status = 'allowed'");
    expect(query).toContain("COALESCE(ai.spam_verdict, 'inbox') <> 'spam'");
    expect(query).not.toContain("ai.status = 'completed'");
  });

  it('extracts up to three live verification codes and skips unrelated mail', () => {
    const codes = buildLiveCodes([
      {
        id: ID_A,
        from_name: 'GitHub',
        from_address: 'noreply@github.com',
        subject: '482910 is your GitHub verification code',
        body_text: 'Enter 482910 to sign in.',
        created_at: '2026-08-03T12:00:00.000Z',
        expiry_type: null,
      },
      {
        id: ID_B,
        from_name: 'Newsletter',
        from_address: 'news@example.com',
        subject: 'Weekly digest 2026',
        body_text: 'Top stories this week.',
        created_at: '2026-08-03T11:59:00.000Z',
        expiry_type: null,
      },
      {
        id: ID_C,
        from_name: 'Linear',
        from_address: 'auth@linear.app',
        subject: 'Sign in to Linear',
        body_text: 'Click the magic link to sign in.',
        created_at: '2026-08-03T11:58:00.000Z',
        expiry_type: 'code',
      },
    ]);
    expect(codes).toEqual([
      {
        message_id: ID_A,
        from_name: 'GitHub',
        from_address: 'noreply@github.com',
        subject: '482910 is your GitHub verification code',
        code: '482910',
        snippet: '',
        received_at: '2026-08-03T12:00:00.000Z',
      },
      {
        message_id: ID_C,
        from_name: 'Linear',
        from_address: 'auth@linear.app',
        subject: 'Sign in to Linear',
        code: null,
        snippet: '',
        received_at: '2026-08-03T11:58:00.000Z',
      },
    ]);
  });

  it('queries due follow-ups, woken snoozes and fresh unread important mail', () => {
    const sql = createMockSql();
    fetchLiveMail(sql, USER_ID);
    const query = sql.calls[0].text;
    expect(query).toContain('m.follow_up_at <= now()');
    expect(query).toContain('m.scheduled_for <= now()');
    expect(query).toContain("ai.priority = 'high'");
    expect(query).toContain("lower(btrim(c.name)) = 'important'");
    expect(query).toContain("COALESCE(m.rule_expiry_type, ai.expiry_type) IS DISTINCT FROM 'code'");
  });

  it('builds live mail items and excludes ids already surfaced as live codes', () => {
    const items = buildLiveMail(
      [
        {
          id: ID_A,
          from_name: 'GitHub',
          from_address: 'noreply@github.com',
          subject: 'Verification code',
          snippet: '482910',
          sent_at: '2026-08-03T12:00:00.000Z',
          reason: 'important',
          is_unread: true,
          is_sent: false,
        },
        {
          id: ID_B,
          from_name: 'Alex',
          from_address: 'alex@example.com',
          subject: 'Contract sign-off',
          ai_preview: 'Needs approval before 4 pm.',
          snippet: 'Hi...',
          sent_at: '2026-08-03T11:50:00.000Z',
          sort_at: '2026-08-03T11:50:00.000Z',
          reason: 'important',
          is_unread: true,
          is_sent: false,
        },
      ],
      new Set([ID_A]),
    );
    expect(items).toEqual([
      {
        message_id: ID_B,
        from_name: 'Alex',
        from_address: 'alex@example.com',
        subject: 'Contract sign-off',
        preview: 'Needs approval before 4 pm.',
        sent_at: '2026-08-03T11:50:00.000Z',
        sort_at: '2026-08-03T11:50:00.000Z',
        reason: 'important',
        unread: true,
        is_sent: false,
        follow_up_at: null,
        scheduled_for: null,
      },
    ]);
  });
});

describe('fetchLatestSummaries', () => {
  it('reads the newest whole-mailbox row of each kind in one statement', () => {
    const sql = createMockSql();
    fetchLatestSummaries(sql, USER_ID);

    expect(sql.calls).toHaveLength(1);
    expect(sql.calls[0].text).toContain('SELECT DISTINCT ON (s.kind) s.kind,');
    expect(sql.calls[0].text).toContain("s.kind IN ('daily_digest', 'daily_news', 'news_picks')");
    expect(sql.calls[0].text).toContain('FROM summaries s');
    expect(sql.calls[0].text).toContain('WHERE s.user_id =');
    expect(sql.calls[0].text).toContain('s.message_id IS NULL');
    expect(sql.calls[0].text).toContain(
      "held.user_id = s.user_id AND held.screening_status <> 'allowed'",
    );
    expect(sql.calls[0].text).toContain("(s.raw -> 'source_message_ids') ? held.id::text");
    expect(sql.calls[0].text).toContain("held.sent_at > s.created_at - interval '1 day'");
    // The screening rule stays tied to the triage kind alone.
    expect(sql.calls[0].text).toContain("s.kind <> 'daily_digest' OR NOT EXISTS");
    expect(sql.calls[0].text).toContain('ORDER BY s.kind, s.created_at DESC');
    expect(sql.calls[0].values).toEqual([USER_ID]);
  });
});

describe('fetchMessageStates', () => {
  // Live archive state excludes Done mail even from an older stored digest.
  it('reads live read-state and done-state, excluding deleted mail', () => {
    const sql = createMockSql();
    fetchMessageStates(sql, USER_ID, [ID_A]);

    expect(sql.calls[0].text).toContain('m.is_unread');
    expect(sql.calls[0].text).toContain('m.is_archived');
    expect(sql.calls[0].text).toContain('m.archived_at');
    expect(sql.calls[0].text).toContain('m.scheduled_for');
    expect(sql.calls[0].text).toContain('WHERE m.user_id =');
    expect(sql.calls[0].text).toContain('::uuid[]');
    expect(sql.calls[0].text).toContain('NOT m.is_deleted');
    expect(sql.calls[0].text).toContain("m.screening_status = 'allowed'");
    expect(sql.calls[0].values).toEqual([USER_ID, [ID_A]]);
  });
});

describe('digestMessageIds', () => {
  it('collects the cited ids without duplicates', () => {
    const row = digestRow([
      { items: [{ message_id: ID_A }, { message_id: ID_B }] },
      { items: [{ message_id: ID_A }, { message_id: ID_C }] },
    ]);
    expect(digestMessageIds(row)).toEqual([ID_A, ID_B, ID_C]);
  });

  it('discards anything that is not a uuid', () => {
    const row = digestRow([
      { items: [{ message_id: ID_A }, { message_id: "'); DROP TABLE messages;--" }] },
      { items: [{ message_id: null }, { message_id: 42 }, {}] },
    ]);
    expect(digestMessageIds(row)).toEqual([ID_A]);
  });

  it('returns nothing for a missing or malformed row', () => {
    expect(digestMessageIds(undefined)).toEqual([]);
    expect(digestMessageIds({ raw: null })).toEqual([]);
    expect(digestMessageIds({ raw: { topics: 'nope' } })).toEqual([]);
  });
});

describe('buildDigest', () => {
  it('folds live read-state into the stored digest', () => {
    const row = digestRow([
      {
        emoji: '↩️',
        title: 'Reply Needed',
        items: [
          { message_id: ID_A, headline: 'Floor plan', note: 'Revised design.' },
          { message_id: ID_B, headline: 'Claim', note: 'Processed.' },
        ],
      },
    ]);
    const digest = nonNull(
      buildDigest(row, [
        { id: ID_A, is_unread: true },
        { id: ID_B, is_unread: false },
      ]),
    );

    expect(digest.overview).toBe('One reply needs you and one message is worth reviewing.');
    expect(digest.created_at).toBe('2026-08-03T05:00:00.000Z');
    expect(digest.topics[0].items).toEqual([
      {
        message_id: ID_A,
        headline: 'Floor plan',
        note: 'Revised design.',
        unread: true,
        done: false,
      },
      { message_id: ID_B, headline: 'Claim', note: 'Processed.', unread: false, done: false },
    ]);
  });

  it('drops items whose message left the mailbox, and topics that empties', () => {
    const row = digestRow([
      { emoji: '🍳', title: 'Kitchen', items: [{ message_id: ID_A }, { message_id: ID_B }] },
      { emoji: '📣', title: 'Gone', items: [{ message_id: ID_C }] },
    ]);
    const digest = nonNull(buildDigest(row, [{ id: ID_A, is_unread: true }]));

    expect(digest.topics).toHaveLength(1);
    expect(digest.topics[0].title).toBe('Kitchen');
    expect(digest.topics[0].items.map((/** @type {any} */ i) => i.message_id)).toEqual([ID_A]);
  });

  it('drops items whose message was rescheduled to the future', () => {
    const row = digestRow([
      { emoji: '↩️', title: 'Reply Needed', items: [{ message_id: ID_A }, { message_id: ID_B }] },
    ]);
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const digest = nonNull(
      buildDigest(row, [
        { id: ID_A, is_unread: true, scheduled_for: future },
        { id: ID_B, is_unread: true, scheduled_for: past },
      ]),
    );

    expect(digest.topics).toHaveLength(1);
    expect(digest.topics[0].items.map((/** @type {any} */ i) => i.message_id)).toEqual([ID_B]);
  });

  // Done means handled, regardless of read state or when it was completed.
  it('drops items done in the last 24 hours, read or not', () => {
    const now = Date.parse('2026-08-03T12:00:00.000Z');
    const row = digestRow([
      {
        emoji: '↩️',
        title: 'Reply Needed',
        items: [{ message_id: ID_A }, { message_id: ID_B }, { message_id: ID_C }],
      },
    ]);
    const digest = nonNull(
      buildDigest(
        row,
        [
          {
            id: ID_A,
            is_unread: false,
            is_archived: true,
            archived_at: '2026-08-03T11:00:00.000Z',
          },
          { id: ID_B, is_unread: true, is_archived: true, archived_at: '2026-08-02T12:00:01.000Z' },
          { id: ID_C, is_unread: false, is_archived: false, archived_at: null },
        ],
        now,
      ),
    );

    expect(
      digest.topics[0].items.map((/** @type {any} */ i) => [i.message_id, i.unread, i.done]),
    ).toEqual([[ID_C, false, false]]);
  });

  it('drops items done more than 24 hours ago, or done before the stamp existed', () => {
    const now = Date.parse('2026-08-03T12:00:00.000Z');
    const row = digestRow([
      {
        emoji: '↩️',
        title: 'Reply Needed',
        items: [{ message_id: ID_A }, { message_id: ID_B }, { message_id: ID_C }],
      },
    ]);
    const digest = nonNull(
      buildDigest(
        row,
        [
          { id: ID_A, is_unread: true, is_archived: true, archived_at: '2026-08-02T12:00:00.000Z' },
          { id: ID_B, is_unread: true, is_archived: true, archived_at: null },
          { id: ID_C, is_unread: false, is_archived: false, archived_at: null },
        ],
        now,
      ),
    );

    // Being unread does not rescue a done one, and being read is not enough
    // to hide an item.
    expect(digest.topics[0].items.map((/** @type {any} */ i) => i.message_id)).toEqual([ID_C]);
  });

  it('ignores a stale stamp on mail that is back in the inbox', () => {
    const now = Date.parse('2026-08-03T12:00:00.000Z');
    const row = digestRow([{ emoji: '↩️', title: 'Reply Needed', items: [{ message_id: ID_A }] }]);
    const digest = nonNull(
      buildDigest(
        row,
        [
          {
            id: ID_A,
            is_unread: true,
            is_archived: false,
            archived_at: '2026-08-03T11:00:00.000Z',
          },
        ],
        now,
      ),
    );

    expect(digest.topics[0].items[0].done).toBe(false);
  });

  it('drops a topic left empty because every item was done long ago', () => {
    const now = Date.parse('2026-08-03T12:00:00.000Z');
    const row = digestRow([
      { emoji: '↩️', title: 'All handled', items: [{ message_id: ID_A }] },
      { emoji: '👀', title: 'Review', items: [{ message_id: ID_B }] },
    ]);
    const digest = nonNull(
      buildDigest(
        row,
        [
          { id: ID_A, is_unread: true, is_archived: true, archived_at: '2026-08-01T12:00:00.000Z' },
          { id: ID_B, is_unread: true, is_archived: false, archived_at: null },
        ],
        now,
      ),
    );

    expect(digest.topics).toHaveLength(1);
    expect(digest.topics[0].title).toBe('Review');
  });

  it('keeps items whose message has no scheduled_for', () => {
    const row = digestRow([{ emoji: '↩️', title: 'Reply Needed', items: [{ message_id: ID_A }] }]);
    const digest = nonNull(buildDigest(row, [{ id: ID_A, is_unread: true, scheduled_for: null }]));
    expect(digest.topics[0].items.map((/** @type {any} */ i) => i.message_id)).toEqual([ID_A]);
  });

  it('is null when no digest has been written yet', () => {
    expect(buildDigest(undefined, [])).toBeNull();
  });

  it('returns sanitized Noise counts without exposing individual messages', () => {
    const row = digestRow([], undefined, {
      count: 99,
      categories: [
        { category: ' marketing ', count: 2 },
        { category: 'automated', count: 1 },
        { category: '', count: 4 },
        { category: 'bad count', count: -1 },
        { category: 'fractional', count: 1.5 },
      ],
    });

    expect(nonNull(buildDigest(row, [])).noise).toEqual({
      count: 3,
      categories: [
        { category: 'marketing', count: 2 },
        { category: 'automated', count: 1 },
      ],
    });
  });
});

describe('buildNews', () => {
  it('drops items without a usable link and empty sections', () => {
    const row = {
      created_at: '2026-08-04T05:00:00.000Z',
      raw: {
        sections: [
          {
            emoji: '💻',
            title: 'GitHub',
            items: [
              {
                title: 'acme/rocket',
                url: 'https://github.com/acme/rocket',
                description: 'Fast',
                note: 'Rust',
                meta: '★ 10',
              },
              { title: 'Bad', url: 'javascript:alert(1)', description: '', note: '', meta: '' },
            ],
          },
          { emoji: '🚀', title: 'Empty', items: [] },
        ],
      },
    };

    const news = nonNull(buildNews(row));
    expect(news.created_at).toBe('2026-08-04T05:00:00.000Z');
    expect(news.sections).toHaveLength(1);
    expect(news.sections[0].items).toEqual([
      {
        title: 'acme/rocket',
        url: 'https://github.com/acme/rocket',
        description: 'Fast',
        note: 'Rust',
        meta: '★ 10',
      },
    ]);
  });

  it('is null when no news has been written yet', () => {
    expect(buildNews(null)).toBeNull();
  });

  describe('with news picks', () => {
    const NOW = Date.parse('2026-08-05T07:59:00.000Z');
    const newsRow = {
      created_at: '2026-08-05T05:00:00.000Z',
      raw: {
        sections: [
          {
            emoji: '💻',
            title: 'GitHub',
            items: [{ title: 'acme/rocket', url: 'https://github.com/acme/rocket' }],
          },
        ],
      },
    };
    const pick = (overrides = {}) => ({
      title: 'A new database',
      url: 'https://db.example/post',
      description: 'It is fast.',
      meta: 'Hacker News · ▲ 250',
      ...overrides,
    });
    /** @param {unknown[]} items @param {string} [createdAt] */
    const picksRow = (items, createdAt = '2026-08-04T06:00:00.000Z') => ({
      created_at: createdAt,
      raw: { items },
    });
    const titles = (/** @type {any} */ news) =>
      news.sections.map((/** @type {any} */ section) => section.title);

    it('adds Picked for you after the other sections', () => {
      const news = nonNull(buildNews(newsRow, picksRow([pick()]), NOW));
      expect(news.created_at).toBe(newsRow.created_at);
      expect(titles(news)).toEqual(['GitHub', 'Picked for you']);
      expect(news.sections[1]).toEqual({
        emoji: '✨',
        title: 'Picked for you',
        items: [{ ...pick(), note: '' }],
      });
    });

    it('leaves out a story another section already has', () => {
      const picks = picksRow([pick({ url: 'https://github.com/acme/rocket/' }), pick()]);
      const news = nonNull(buildNews(newsRow, picks, NOW));
      expect(news.sections[1].items.map((item) => item.title)).toEqual(['A new database']);
    });

    it('hides picks older than 26 hours', () => {
      const picks = picksRow([pick()]);
      expect(titles(buildNews(newsRow, picks, NOW))).toContain('Picked for you');
      expect(titles(buildNews(newsRow, picks, NOW + 2 * 60_000))).toEqual(['GitHub']);
    });

    it('shows picks when there is no other news', () => {
      const picks = picksRow([pick()]);
      const news = nonNull(buildNews(undefined, picks, NOW));
      expect(news.created_at).toBe(picks.created_at);
      expect(titles(news)).toEqual(['Picked for you']);
      expect(buildNews(undefined, picks, NOW + 2 * 60_000)).toBeNull();
    });

    it('adds no section for an empty list', () => {
      expect(titles(buildNews(newsRow, picksRow([]), NOW))).toEqual(['GitHub']);
      expect(buildNews(undefined, picksRow([]), NOW)).toBeNull();
    });

    it('drops a pick without a web link', () => {
      const picks = picksRow([pick({ url: 'javascript:alert(1)' })]);
      expect(titles(buildNews(newsRow, picks, NOW))).toEqual(['GitHub']);
    });
  });
});

describe('fetchOwnedTask', () => {
  it('selects a gathered task scoped to the owner', () => {
    const sql = createMockSql();
    fetchOwnedTask(sql, TASK_ID, USER_ID);

    expect(sql.calls[0].text).toContain('FROM tasks t');
    expect(sql.calls[0].values).toEqual([TASK_ID, USER_ID]);
  });
});

describe('deleteOwnedTask', () => {
  it("deletes only the owner's task row", () => {
    const sql = createMockSql();
    deleteOwnedTask(sql, TASK_ID, USER_ID);

    expect(sql.calls[0].text).toContain('DELETE FROM tasks t');
    expect(sql.calls[0].values).toEqual([TASK_ID, USER_ID]);
  });
});

describe('updateTaskDueDate', () => {
  it("moves only the owner's task to the new due date", () => {
    const sql = createMockSql();
    updateTaskDueDate(sql, TASK_ID, USER_ID, '2026-08-25');

    expect(sql.calls[0].text).toContain('UPDATE tasks t SET due_date =');
    expect(sql.calls[0].text).toContain(
      `RETURNING t.id, to_char(t.due_date, 'YYYY-MM-DD') AS due_date`,
    );
    expect(sql.calls[0].values).toEqual(['2026-08-25', TASK_ID, USER_ID]);
  });
});

function tasksUrl(query = '') {
  return new URL(`https://cookie-web-tasks.example/tasks${query}`);
}

describe('getTasks', () => {
  it("returns the caller's gathered tasks with a null digest/news and live signals when unwritten", async () => {
    const sql = createMockSql([
      [{ id: TASK_ID, source: 'email', content: 'Reply to Ana' }],
      [],
      [],
      [],
    ]);
    const response = await getTasks(sql, USER_ID, tasksUrl());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(body.tasks).toHaveLength(1);
    expect(body.digest).toBeNull();
    expect(body.news).toBeNull();
    expect(body.live).toEqual({ codes: [], mail: [] });
    // Tasks, summaries, live code candidates, and live mail in parallel.
    expect(sql.calls).toHaveLength(4);
  });

  it('tells the triage and news rows of the one summary read apart by kind', async () => {
    const news = {
      kind: 'daily_news',
      created_at: '2026-08-04T05:00:00.000Z',
      raw: { sections: [{ title: 'GitHub', items: [{ title: 'Repo', url: 'https://x.test/r' }] }] },
    };
    const digest = { kind: 'daily_digest', ...digestRow([]) };
    // Whichever order the rows come back in.
    for (const rows of [
      [digest, news],
      [news, digest],
    ]) {
      const body = await (
        await getTasks(createMockSql([[], rows, [], []]), USER_ID, tasksUrl())
      ).json();
      expect(body.digest.overview).toBe(digest.summary);
      expect(body.news.sections[0].title).toBe('GitHub');
    }
    const picks = {
      kind: 'news_picks',
      created_at: new Date().toISOString(),
      raw: { items: [{ title: 'Pick', url: 'https://x.test/p' }] },
    };
    const withPicks = await (
      await getTasks(createMockSql([[], [picks, news], [], []]), USER_ID, tasksUrl())
    ).json();
    expect(withPicks.news.sections.map((/** @type {any} */ section) => section.title)).toEqual([
      'GitHub',
      'Picked for you',
    ]);
    const onlyNews = await (
      await getTasks(createMockSql([[], [news], [], []]), USER_ID, tasksUrl())
    ).json();
    expect(onlyNews.digest).toBeNull();
    expect(onlyNews.news.created_at).toBe(news.created_at);
  });

  it('composes the digest with live read-state alongside the tasks and live OTP/mail signals', async () => {
    const sql = createMockSql([
      [],
      [
        {
          kind: 'daily_digest',
          summary: 'One reply needs you.',
          created_at: '2026-08-03T05:00:00.000Z',
          raw: {
            topics: [
              {
                emoji: '↩️',
                title: 'Reply Needed',
                items: [{ message_id: ID_A, headline: 'Floor plan', note: 'Revised design.' }],
              },
            ],
            noise: { categories: [{ category: 'marketing', count: 2 }] },
          },
        },
      ],
      [
        {
          id: ID_B,
          from_name: 'GitHub',
          from_address: 'noreply@github.com',
          subject: 'Your GitHub verification code: 482910',
          body_text: 'Use 482910 to verify your sign-in.',
          created_at: '2026-08-03T12:00:00.000Z',
          expiry_type: 'code',
        },
      ],
      [
        {
          id: ID_C,
          from_name: 'Maya',
          from_address: 'maya@example.com',
          subject: 'Need numbers before standup',
          ai_preview: 'Can you share the Q3 slide?',
          sent_at: '2026-08-03T11:55:00.000Z',
          sort_at: '2026-08-03T11:55:00.000Z',
          reason: 'important',
          is_unread: true,
          is_sent: false,
        },
      ],
      [{ id: ID_A, is_unread: true }],
    ]);
    const response = await getTasks(sql, USER_ID, tasksUrl());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(sql.calls[4].text).toContain('m.is_unread');
    expect(sql.calls[4].text).toContain('m.archived_at');
    expect(body.digest.topics[0].items[0]).toEqual({
      message_id: ID_A,
      headline: 'Floor plan',
      note: 'Revised design.',
      unread: true,
      done: false,
    });
    expect(body.live.codes).toHaveLength(1);
    expect(body.live.codes[0].code).toBe('482910');
    expect(body.live.mail).toHaveLength(1);
    expect(body.live.mail[0].message_id).toBe(ID_C);
  });

  it('passes a valid date query param through to fetchTasks', async () => {
    const sql = createMockSql([[], [], [], []]);
    await getTasks(sql, USER_ID, tasksUrl('?date=2026-08-25'));
    expect(sql.calls[0].values).toContain('2026-08-25');
  });

  it('falls back to null (CURRENT_DATE) for a missing or invalid date, never a 400', async () => {
    const sql = createMockSql([[], [], [], []]);
    const response = await getTasks(sql, USER_ID, tasksUrl('?date=not-a-date'));

    expect(response.status).toBe(200);
    expect(sql.calls[0].values).not.toContain('not-a-date');
  });
});

describe('postTasks', () => {
  it('completes a gathered task', async () => {
    const sql = createMockSql([[{ id: TASK_ID }], []]);
    const response = await postTasks(sql, USER_ID, { id: TASK_ID, action: 'complete' }, undefined);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('rejects a malformed id before touching the database', async () => {
    const sql = createMockSql();
    const response = await postTasks(
      sql,
      USER_ID,
      { id: 'not-a-uuid', action: 'complete' },
      undefined,
    );
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it('rejects an unsupported action', async () => {
    const sql = createMockSql();
    const response = await postTasks(sql, USER_ID, { id: TASK_ID, action: 'delete' }, undefined);
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it('reschedules a gathered task', async () => {
    const sql = createMockSql([[{ id: TASK_ID }], [{ id: TASK_ID, due_date: '2026-08-25' }]]);
    const response = await postTasks(
      sql,
      USER_ID,
      { id: TASK_ID, action: 'reschedule', due_date: '2026-08-25' },
      undefined,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      task: { id: TASK_ID, due_date: '2026-08-25' },
    });
  });

  it('rejects a malformed due_date before touching the database', async () => {
    const sql = createMockSql();
    const response = await postTasks(
      sql,
      USER_ID,
      { id: TASK_ID, action: 'reschedule', due_date: 'next tuesday' },
      undefined,
    );
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  // Not found in the gathered `tasks` table falls back to task_items via
  // updateTaskItem, which owns that table's ownership check and Meili sync.
  it('completes a task_items row via the fallback path when the gathered table has no match', async () => {
    const sql = createMockSql([
      [],
      [{ recurrence: null, dueDate: null }],
      [{ id: TASK_ID, parentId: null }],
      [
        {
          id: TASK_ID,
          projectId: null,
          parentId: null,
          dueDate: null,
          completedAt: '2026-08-25T00:00:00.000Z',
        },
      ],
    ]);
    const response = await postTasks(sql, USER_ID, { id: TASK_ID, action: 'complete' }, undefined);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('reschedules a task_items row via the fallback path when the gathered table has no match', async () => {
    const sql = createMockSql([
      [],
      [{ id: TASK_ID, parentId: null }],
      [{ id: TASK_ID, projectId: null, parentId: null, dueDate: '2026-08-25', completedAt: null }],
    ]);
    const response = await postTasks(
      sql,
      USER_ID,
      { id: TASK_ID, action: 'reschedule', due_date: '2026-08-25' },
      undefined,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      task: { id: TASK_ID, due_date: '2026-08-25' },
    });
  });

  it('rejects an impossible calendar due_date before touching the database', async () => {
    const sql = createMockSql();
    const response = await postTasks(
      sql,
      USER_ID,
      { id: TASK_ID, action: 'reschedule', due_date: '2026-02-31' },
      undefined,
    );
    expect(response.status).toBe(400);
    expect(sql).not.toHaveBeenCalled();
  });

  it("advances a recurring task_items row using the caller's today and its stored occurrence", async () => {
    const existing = {
      id: TASK_ID,
      kind: 'task',
      projectId: null,
      parentId: null,
      recurrence: 'every day',
      dueDate: '2026-08-24',
      completedAt: null,
      dueTime: null,
      timeZone: null,
      labels: [],
    };
    const sql = createMockSql([
      [],
      [{ recurrence: 'every day', dueDate: '2026-08-24' }],
      [existing],
      [{ ...existing, dueDate: '2026-08-26' }],
    ]);
    const response = await postTasks(
      sql,
      USER_ID,
      { id: TASK_ID, action: 'complete', today: '2026-08-25' },
      undefined,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(sql.calls[1].text).toContain('FROM task_items t');
    expect(sql.calls[1].values).toEqual([TASK_ID, USER_ID]);
    const update = sql.calls.find((/** @type {any} */ call) =>
      call.text.includes('UPDATE task_items'),
    );
    // The next occurrence after both the stored due date and the caller's day.
    expect(update.values).toContain('2026-08-26');
  });

  it('falls back to the UTC date when completing a recurring task without today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-27T12:00:00Z'));
    try {
      const existing = {
        id: TASK_ID,
        kind: 'task',
        projectId: null,
        parentId: null,
        recurrence: 'every day',
        dueDate: '2026-08-24',
        completedAt: null,
        dueTime: null,
        timeZone: null,
        labels: [],
      };
      const sql = createMockSql([
        [],
        [{ recurrence: 'every day', dueDate: '2026-08-24' }],
        [existing],
        [{ ...existing, dueDate: '2026-08-28' }],
      ]);
      const response = await postTasks(
        sql,
        USER_ID,
        { id: TASK_ID, action: 'complete' },
        undefined,
      );

      expect(response.status).toBe(200);
      const update = sql.calls.find((/** @type {any} */ call) =>
        call.text.includes('UPDATE task_items'),
      );
      expect(update.values).toContain('2026-08-28');
    } finally {
      vi.useRealTimers();
    }
  });

  it('404s when neither the gathered table nor task_items owns the id', async () => {
    const sql = createMockSql([[], []]);
    const response = await postTasks(sql, USER_ID, { id: TASK_ID, action: 'complete' }, undefined);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Task not found' });
  });
});
