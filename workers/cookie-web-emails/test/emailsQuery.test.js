import { describe, expect, test } from 'vitest';
import { fetchEmails, fetchMailboxCounts } from '../src/emails.js';

// Ported from Cookie-Web's api/_lib/__tests__/emails-query.test.js — the
// folder-predicate and query-shape suite, unchanged apart from moving with
// the queries.

function captureQuery() {
  let text = '';
  /** @type {any} */
  const sql = (/** @type {TemplateStringsArray} */ strings, /** @type {any[]} */ ...values) => {
    text = strings.reduce((acc, part, i) => {
      if (i === 0) return part;
      const value = values[i - 1];
      if (value?.__frag) return acc + value.text + part;
      return `${acc}?${part}`;
    }, '');
    const frag = /** @type {any} */ ([]);
    frag.__frag = true;
    frag.text = text;
    return frag;
  };
  return { sql, query: () => text };
}

/**
 * Returns the subquery of fetchMailboxCounts that produces the `name` column.
 *
 * @param {string} name
 */
function mailboxCount(name) {
  const capture = captureQuery();
  fetchMailboxCounts(capture.sql, USER_ID);
  const query = capture.query();
  if (name === 'mailbox') return query.slice(query.indexOf(') AS presence'));
  const end = query.indexOf(`) AS ${name}`);
  expect(end).toBeGreaterThan(0);
  return query.slice(query.lastIndexOf('(\n        SELECT', end), end);
}

const USER_ID = '99999999-9999-4999-8999-999999999999';

describe('fetchEmails', () => {
  test('makes unfinished classification reviewable without bypassing ownership or screening', () => {
    const capture = captureQuery();
    fetchEmails(capture.sql, USER_ID, 50, null, 'processing');
    expect(capture.query()).toContain("ai.status IS DISTINCT FROM 'completed'");
    expect(capture.query()).toContain("m.screening_status = 'allowed'");
    expect(capture.query()).toContain('m.user_id = ?');
    expect(capture.query()).toContain('NOT m.is_deleted');
    expect(capture.query()).toContain('NOT m.is_archived AND NOT m.is_sent');
    expect(capture.query()).toContain('ai.status AS ai_status');
    expect(capture.query()).toContain('ai.preview AS ai_preview');
    expect(capture.query()).toContain('LIMIT ?');
  });
  test('gets expires_at for the whole page in one batch call, not per row', () => {
    const capture = captureQuery();
    fetchEmails(capture.sql, USER_ID, 50, null, 'inbox');
    const query = capture.query();
    expect(query).toContain(
      'LEFT JOIN message_expires_at_batch(?, (SELECT array_agg(id) FROM page)) expiring',
    );
    expect(query).toContain('ON expiring.message_id = m.id');
    expect(query).toContain('expiring.expires_at,');
    expect(query).toMatch(/GROUP BY m\.id,[^\n]*expiring\.expires_at/);
    expect(query).not.toContain('message_expires_at(m.id)');
  });
  test.each([
    ['screening', 'held'],
    ['blocked', 'blocked'],
  ])(
    'keeps %s mail reviewable despite archive, spam, or pending classification',
    (folder, status) => {
      const capture = captureQuery();
      fetchEmails(capture.sql, USER_ID, 50, null, folder);
      const query = capture.query();
      expect(query).toContain(`m.screening_status = '${status}'`);
      expect(query).not.toContain("m.screening_status = 'allowed'");
      expect(query).not.toContain('NOT m.is_archived');
      expect(query).not.toContain("ai.status = 'completed'");
      expect(query).toContain('m.user_id = ?');
      expect(query).toContain('NOT m.is_deleted');
    },
  );
  test.each(['inbox', 'spam', 'snoozed', 'starred', 'done', 'label'])(
    'excludes withheld messages from the %s folder',
    (folder) => {
      const capture = captureQuery();
      fetchEmails(capture.sql, USER_ID, 50, null, folder, 'Tag');
      expect(capture.query()).toContain("m.screening_status = 'allowed'");
    },
  );
  test.each([
    ['first page', null],
    [
      'cursor page',
      { sentAt: '2026-07-13T12:00:00.000Z', id: '11111111-1111-1111-1111-111111111111' },
    ],
  ])('groups joined AI and live thread-summary fields for the %s query', (_name, cursor) => {
    const capture = captureQuery();

    fetchEmails(capture.sql, USER_ID, 50, cursor, 'inbox');

    expect(capture.query()).toContain(
      'GROUP BY m.id, t.ai_summary, t.ai_summary_message_id, tmeta.newest_message_id, tmeta.has_attachments, ai.spam_score, ai.spam_verdict, ai.priority',
    );
    expect(capture.query()).toContain('ai.priority,');
    expect(capture.query()).toContain('t.ai_summary');
    expect(capture.query()).toContain('t.ai_summary_message_id');
    expect(capture.query()).toContain('ORDER BY newest.sent_at DESC, newest.id DESC');
    expect(capture.query()).toContain('AS has_ai_summary');
    expect(capture.query()).toContain('JOIN threads t ON t.id = m.thread_id');
    expect(capture.query()).toContain('m.scheduled_for');
    expect(capture.query()).toContain('m.follow_up_at');
    expect(capture.query()).toContain('LEFT JOIN email_categories c');
    expect(capture.query()).toContain('AS category');
    expect(capture.query()).toContain('m.scheduled_for IS NULL OR m.scheduled_for <= now()');
  });

  test('waits for completed classification in both inbox rows and unread counts', () => {
    const capture = captureQuery();
    fetchEmails(capture.sql, USER_ID, 50, null, 'inbox');
    expect(capture.query()).toContain("ai.status = 'completed'");
    expect(mailboxCount('unread')).toContain("ai.status = 'completed'");
    fetchEmails(capture.sql, USER_ID, 50, null, 'sent');
    expect(capture.query()).not.toContain("ai.status = 'completed'");
  });

  test('normalizes double-encoded recipients to a jsonb object, like the contacts view does', () => {
    const capture = captureQuery();

    fetchEmails(capture.sql, USER_ID, 50, null, 'inbox');

    expect(capture.query()).toContain("jsonb_typeof(m.recipients) = 'string'");
    expect(capture.query()).toContain("(m.recipients #>> '{}')::jsonb");
    expect(capture.query()).toContain('ELSE m.recipients END AS recipients');
  });

  test('does not transfer message bodies in list rows', () => {
    const capture = captureQuery();

    fetchEmails(capture.sql, USER_ID, 50, null, 'inbox');

    expect(capture.query()).not.toContain('body_text');
    expect(capture.query()).not.toContain('ai.summary');
  });

  test.each([
    null,
    { sentAt: '2026-07-13T12:00:00.000Z', id: '11111111-1111-1111-1111-111111111111' },
  ])('selects only future scheduled messages for the snoozed folder', (cursor) => {
    const capture = captureQuery();

    fetchEmails(capture.sql, USER_ID, 50, cursor, 'snoozed');

    expect(capture.query()).toContain('m.scheduled_for > now()');
    expect(capture.query()).not.toContain("? = 'snoozed'");
    expect(capture.query()).toContain(
      'GROUP BY m.id, t.ai_summary, t.ai_summary_message_id, tmeta.newest_message_id, tmeta.has_attachments, ai.spam_score, ai.spam_verdict, ai.priority, ai.status, ai.enrichment_attempts, ai.preview, expiring.expires_at, c.id',
    );
  });

  test.each([
    ['first page', null],
    [
      'cursor page',
      { sentAt: '2026-07-13T12:00:00.000Z', id: '11111111-1111-1111-1111-111111111111' },
    ],
  ])('selects archived messages for the Done %s query', (_name, cursor) => {
    const capture = captureQuery();

    fetchEmails(capture.sql, USER_ID, 50, cursor, 'done');

    expect(capture.query()).toContain('AND (m.is_archived)');
    expect(capture.query()).not.toContain("? = 'done'");
    expect(capture.query()).toContain(
      'GROUP BY m.id, t.ai_summary, t.ai_summary_message_id, tmeta.newest_message_id, tmeta.has_attachments, ai.spam_score, ai.spam_verdict, ai.priority',
    );
  });

  test('inlines the inbox folder predicate so the 0035 partial index can apply', () => {
    const capture = captureQuery();

    fetchEmails(capture.sql, USER_ID, 50, null, 'inbox');

    expect(capture.query()).toContain('WITH page AS MATERIALIZED');
    expect(capture.query()).toContain('UNION ALL');
    expect(capture.query()).toContain('NOT m.is_sent');
    expect(capture.query()).not.toContain("? = 'inbox'");
  });

  test('includes due sent follow-ups without a later inbound reply and sorts by reminder time', () => {
    const capture = captureQuery();

    fetchEmails(capture.sql, USER_ID, 50, null, 'inbox');

    expect(capture.query()).toContain('m.is_sent');
    expect(capture.query()).toContain('m.follow_up_at <= now()');
    expect(capture.query()).toContain('FROM messages reply');
    expect(capture.query()).toContain('reply.user_id = m.user_id');
    expect(capture.query()).toContain('reply.thread_id = m.thread_id');
    expect(capture.query()).toContain('reply.sent_at > m.sent_at');
    expect(capture.query()).toContain("reply.screening_status = 'allowed'");
    expect(capture.query()).toContain(
      'CASE WHEN m.is_sent THEN m.follow_up_at ELSE coalesce(m.scheduled_for, m.sent_at) END AS sort_at',
    );
    expect(capture.query()).toContain(
      'ORDER BY CASE WHEN m.is_sent THEN m.follow_up_at ELSE coalesce(m.scheduled_for, m.sent_at) END DESC',
    );
  });

  test('selects starred messages as a real folder rather than a client filter', () => {
    const capture = captureQuery();

    fetchEmails(capture.sql, USER_ID, 50, null, 'starred');

    expect(capture.query()).toContain('AND (m.is_starred)');
    expect(capture.query()).toContain('NOT m.is_deleted');
  });

  test('selects a named label folder via an existence subquery', () => {
    const capture = captureQuery();

    fetchEmails(capture.sql, USER_ID, 50, null, 'label', 'Invoices');

    expect(capture.query()).toContain('FROM message_labels tagged');
    expect(capture.query()).toContain('tagged_l.name = ?');
  });
});

describe('fetchMailboxCounts unread', () => {
  // is_unread stays in the WHERE, matching the partial index
  // messages_unread_idx; spam exclusion stays in the FILTER since it depends
  // on the joined message_ai row.
  test('excludes spam inside the aggregate filter, not the WHERE clause', () => {
    const query = mailboxCount('unread');

    expect(query).toMatch(
      /count\(m\.id\) FILTER \(\s*WHERE ai\.status = 'completed'\s*AND COALESCE\(ai\.spam_verdict, 'inbox'\) <> 'spam'\s*\)/,
    );
    expect(query).toContain('WHERE m.user_id = ? AND m.is_unread');
    expect(query.slice(query.indexOf('WHERE m.user_id'))).not.toContain('spam');
  });
});

// The Spam folder predicate (folderPredicate('spam') plus the list's
// NOT is_deleted) and this count must agree, or the sidebar would show a
// folder that opens empty, or hide one that has mail in it.
describe('fetchMailboxCounts spam', () => {
  test('counts exactly what the Spam folder lists', () => {
    const query = mailboxCount('mailbox');

    expect(query).toContain("ai.spam_verdict = 'spam'");
    expect(query).toContain('NOT m.is_deleted AND NOT m.is_archived AND NOT m.is_sent');
    expect(query).toContain("count(*) FILTER (WHERE ai.spam_verdict = 'spam')::int AS spam");
    expect(query.match(/JOIN message_ai/g)).toHaveLength(1);
    expect(query).toContain(
      "count(*) FILTER (WHERE ai.status IS DISTINCT FROM 'completed')::int AS processing",
    );
  });
});

// Likewise for Snoozed: the count and folderPredicate('snoozed') must agree.
describe('fetchMailboxCounts snoozed', () => {
  test('counts exactly what the Snoozed folder lists', () => {
    const query = mailboxCount('mailbox');

    expect(query).toContain('m.scheduled_for > now()');
    expect(query).toContain("COALESCE(ai.spam_verdict, 'inbox') <> 'spam'");
    expect(query).toContain('NOT m.is_deleted AND NOT m.is_archived AND NOT m.is_sent');
    expect(query).toContain(')::int AS snoozed');
    expect(query).toContain("ai.status = 'completed'");
  });
});

// The screening half of the WHERE must spell out NOT is_sent so the planner
// can use the partial index messages_screening_queue_idx (whose predicate
// includes it); the FILTERs already imply it, so the counts are unchanged.
describe('fetchMailboxCounts presence', () => {
  test('restates NOT is_sent so the screening partial index applies', () => {
    const query = mailboxCount('presence');

    expect(query).toContain(
      "AND (m.is_starred OR (NOT m.is_sent AND m.screening_status <> 'allowed'))",
    );
    expect(query).toContain(
      "count(*) FILTER (WHERE NOT m.is_sent AND m.screening_status = 'held')",
    );
  });
});
