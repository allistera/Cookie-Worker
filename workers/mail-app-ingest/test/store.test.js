import { describe, expect, test } from 'vitest';
import { PROMPT_VERSION } from '../src/enrich.js';
import { emailAlreadyStored, storeEmail } from '../src/store.js';
import { createMockSql } from './helpers.js';

function record(overrides = {}) {
  return {
    messageId: '<id@example.com>',
    references: [],
    fromName: 'Alice',
    fromAddress: 'alice@example.com',
    recipients: { to: [], cc: [], bcc: [] },
    subject: 'Subject',
    snippet: 'Snippet',
    bodyText: 'Body',
    bodyHtml: null,
    sentAt: new Date('2026-07-08T12:00:00Z'),
    headers: [],
    attachments: [],
    rawSize: 123,
    truncated: false,
    envelopeFrom: 'alice@example.com',
    envelopeTo: 'inbox@example.org',
    ...overrides,
  };
}

describe('storeEmail', () => {
  test('detects duplicates before attachment work starts', async () => {
    const sql = createMockSql({ lookupRows: [{ user_id: 'u', is_duplicate: true }] });
    await expect(emailAlreadyStored(sql, '<id@example.com>', 'owner@example.com')).resolves.toEqual(
      { userId: 'u', alreadyStored: true },
    );
    expect(sql.transactions).toHaveLength(0);
  });

  test('resolves the owner for a message not seen before', async () => {
    const sql = createMockSql();
    await expect(emailAlreadyStored(sql, '<id@example.com>', 'owner@example.com')).resolves.toEqual(
      { userId: 'user-1', alreadyStored: false },
    );
    expect(sql.queries).toHaveLength(1);
    expect(sql.queries[0].values).toEqual(['<id@example.com>', 'owner@example.com']);
  });

  // The caller already resolved the owner, so storing never reads users again.
  test('stores under the owner id it is given without another lookup', async () => {
    const sql = createMockSql();
    await storeEmail(sql, record(), 'user-1');
    expect(sql.queries).toHaveLength(0);
    expect(sql.transactions[0][0].values).toEqual(['user-1']);
    expect(sql.transactions[0][1].values).toContain('user-1');
    expect(sql.transactions[0][3].values).toContain('user-1');
  });

  test('inserts a new thread and message', async () => {
    const sql = createMockSql();
    const result = await storeEmail(sql, record(), 'user-1');
    expect(result.outcome).toBe('inserted');
    expect(result.messageUuid).toEqual(expect.any(String));
    expect(sql.transactions[0]).toHaveLength(6);
    expect(sql.transactions[0][0].text).toContain('pg_advisory_xact_lock');
    expect(sql.transactions[0][1].text).toContain('AS is_duplicate');
    expect(sql.transactions[0][2].text).toContain('INSERT INTO threads');
    expect(sql.transactions[0][2].text).toContain('message_count');
    expect(sql.transactions[0][2].values).toContain(1);
    expect(sql.transactions[0][3].text).toContain('INSERT INTO messages');
    expect(sql.transactions[0][3].text).toContain('RETURNING');
    // Must go through tx.json (a real jsonb parameter), not a manually
    // JSON.stringify'd string cast with ::jsonb - see store.js's comment.
    expect(sql.transactions[0][3].values).toContainEqual({ __pgJson: { to: [], cc: [], bcc: [] } });
    expect(sql.transactions[0][3].values).toContainEqual({ __pgJson: [] });
    expect(sql.transactions[0][4].text).toContain('INSERT INTO message_ai');
    // The pending row carries the same prompt version that enrichment writes.
    expect(sql.transactions[0][4].values).toContain(PROMPT_VERSION);
    expect(sql.transactions[0][5].text).toContain('FROM label_rules');
  });

  test('applies a matching tag rule in the same transaction as the insert', async () => {
    const sql = createMockSql({
      ruleRows: [
        {
          rule_id: 'rule-1',
          label_id: 'label-1',
          match_type: 'all',
          field: 'subject',
          operator: 'contains',
          value: 'subject',
        },
      ],
    });
    const result = await storeEmail(sql, record(), 'user-1');

    expect(result.outcome).toBe('inserted');
    const ruleInsert = sql.transactions[0].find((q) =>
      q.text.includes('INSERT INTO message_labels'),
    );
    expect(ruleInsert.values).toEqual([result.messageUuid, 'rule', 'rule-1', 'label-1', 'user-1']);
  });

  test('returns duplicate without writing', async () => {
    const sql = createMockSql({
      lookupRows: [{ user_id: 'u', is_duplicate: true, thread_id: null }],
    });
    await expect(storeEmail(sql, record(), 'user-1')).resolves.toEqual({
      outcome: 'duplicate',
      messageUuid: null,
    });
    // The lock+lookup still run inside a transaction (needed to serialize
    // per-user), but nothing is written once is_duplicate comes back true.
    expect(sql.transactions).toHaveLength(1);
    expect(sql.transactions[0]).toHaveLength(2);
    expect(sql.transactions[0][0].text).toContain('pg_advisory_xact_lock');
    expect(sql.transactions[0][1].text).toContain('AS is_duplicate');
  });

  test('reuses referenced thread and bumps counters', async () => {
    const sql = createMockSql({
      lookupRows: [{ user_id: 'u', is_duplicate: false, thread_id: 'thread-1' }],
    });
    await storeEmail(sql, record({ references: ['<parent@example.com>'] }), 'user-1');
    expect(sql.transactions[0]).toHaveLength(7);
    expect(sql.transactions[0][0].text).toContain('pg_advisory_xact_lock');
    expect(sql.transactions[0][1].text).toContain('AS is_duplicate');
    expect(sql.transactions[0][2].text).toContain('INSERT INTO messages');
    expect(sql.transactions[0][3].text).toContain('SET follow_up_at = NULL');
    expect(sql.transactions[0][3].text).toContain("arrival.screening_status = 'allowed'");
    expect(sql.transactions[0][3].text).toContain('user_id =');
    expect(sql.transactions[0][3].text).toContain('thread_id =');
    expect(sql.transactions[0][3].text).toContain('sent_at <');
    expect(sql.transactions[0][4].text).toContain('INSERT INTO message_ai');
    // The pending row carries the same prompt version that enrichment writes.
    expect(sql.transactions[0][4].values).toContain(PROMPT_VERSION);
    expect(sql.transactions[0][5].text).toContain('FROM label_rules');
    expect(sql.transactions[0][6].text).toContain('UPDATE threads');
  });

  test('returns duplicate when concurrent insert wins (RETURNING empty)', async () => {
    const sql = createMockSql({
      lookupRows: [{ user_id: 'u', is_duplicate: false, thread_id: 'thread-1' }],
      messageInsertReturns: [],
    });
    await expect(storeEmail(sql, record(), 'user-1')).resolves.toEqual({
      outcome: 'duplicate',
      messageUuid: null,
    });
    // Message insert ran; attachments/counter update did not. Existing thread is kept.
    expect(sql.transactions[0]).toHaveLength(3);
    expect(sql.transactions[0][2].text).toContain('INSERT INTO messages');
  });

  test('deletes empty thread when concurrent insert wins on a new thread', async () => {
    const sql = createMockSql({ messageInsertReturns: [] });
    await expect(storeEmail(sql, record(), 'user-1')).resolves.toEqual({
      outcome: 'duplicate',
      messageUuid: null,
    });
    expect(sql.transactions[0][2].text).toContain('INSERT INTO threads');
    expect(sql.transactions[0][3].text).toContain('INSERT INTO messages');
    expect(sql.transactions[0][4].text).toContain('DELETE FROM threads');
  });

  test('throws when no user matches', async () => {
    const sql = createMockSql({ lookupRows: [] });
    await expect(
      emailAlreadyStored(sql, '<id@example.com>', 'missing@example.com'),
    ).rejects.toThrow('no users row matches');
  });

  test('persists an uploaded attachment blob URL', async () => {
    const sql = createMockSql();
    await storeEmail(
      sql,
      record({
        attachments: [
          {
            filename: null,
            mime_type: 'text/plain',
            size: 3,
            blob_url: 'https://store.private.blob.vercel-storage.com/mail-attachments/hash/0',
          },
        ],
      }),
      'user-1',
    );
    const attachmentStatement = sql.transactions[0].find((statement) =>
      statement.text.includes('INSERT INTO attachments'),
    );
    expect(attachmentStatement.text).toContain('blob_url');
    expect(attachmentStatement.values).toContainEqual({
      __pgJson: [
        expect.objectContaining({
          blob_url: 'https://store.private.blob.vercel-storage.com/mail-attachments/hash/0',
        }),
      ],
    });
  });

  test('propagates transaction failures', async () => {
    const sql = createMockSql({ transactionRejects: true });
    await expect(storeEmail(sql, record(), 'user-1')).rejects.toThrow('transaction failed');
  });
});
