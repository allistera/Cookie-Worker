import { describe, expect, test } from 'vitest';
import { MESSAGES_INDEX, attachmentTerms } from '../meili/messages.js';

describe('message search document mapping', () => {
  test('normalizes an empty message into searchable defaults', () => {
    expect(MESSAGES_INDEX.toDocument({ id: 12, user_id: 34 })).toEqual({
      id: '12',
      user_id: '34',
      subject: '',
      body: '',
      from_name: '',
      from_address: '',
      to_address: [],
      to_name: [],
      labels: [],
      sent_at: 0,
      sent_date: '',
      scheduled_for: 0,
      is_unread: false,
      is_starred: false,
      is_archived: false,
      is_sent: false,
      is_deleted: false,
      has_attachments: false,
      is_spam: false,
      size_bytes: 0,
      attachment_terms: [],
    });
  });

  test('indexes recipients from all envelopes while ignoring absent names and addresses', () => {
    const document = MESSAGES_INDEX.toDocument({
      id: 'message',
      user_id: 'owner',
      subject: 'Meeting',
      body_text: 'Agenda',
      from_name: 'Sender',
      from_address: 'sender@example.com',
      recipients: {
        to: ['one@example.com', { name: 'Two', address: 'two@example.com' }],
        cc: [null, {}, { name: 'Name only' }],
        bcc: [{ address: 'three@example.com' }, 'four@example.com'],
      },
      labels: [{ name: 'Work' }, { name: 123 }],
      sent_at: '2026-01-01T00:00:00.999Z',
      scheduled_for: '2026-01-02T00:00:00.999Z',
      is_unread: 1,
      is_starred: true,
      is_archived: true,
      is_sent: true,
      is_deleted: true,
      has_attachments: true,
      spam_verdict: 'spam',
    });
    expect(document).toEqual({
      id: 'message',
      user_id: 'owner',
      subject: 'Meeting',
      body: 'Agenda',
      from_name: 'Sender',
      from_address: 'sender@example.com',
      to_address: ['one@example.com', 'two@example.com', 'three@example.com', 'four@example.com'],
      to_name: ['Two', 'Name only'],
      labels: ['Work', '123'],
      sent_at: 1767225600,
      sent_date: '2026-01-01 00:00 UTC',
      scheduled_for: 1767312000,
      is_unread: true,
      is_starred: true,
      is_archived: true,
      is_sent: true,
      is_deleted: true,
      has_attachments: true,
      is_spam: true,
      size_bytes: 0,
      attachment_terms: [],
    });
  });

  test.each(['held', 'blocked'])(
    'excludes %s messages from ordinary search',
    (screening_status) => {
      expect(MESSAGES_INDEX.toDocument({ id: 'message', screening_status }).is_deleted).toBe(true);
    },
  );

  test.each(['allowed', 'pending', undefined])(
    'keeps undeleted %s messages visible',
    (screening_status) => {
      expect(
        MESSAGES_INDEX.toDocument({ id: 'message', screening_status, spam_verdict: 'ham' }),
      ).toMatchObject({ is_deleted: false, is_spam: false });
    },
  );

  test.each([{ to: ['to@example.com'] }, { cc: ['cc@example.com'] }, { bcc: ['bcc@example.com'] }])(
    'accepts a partial recipient envelope %j',
    (recipients) => {
      expect(MESSAGES_INDEX.toDocument({ recipients }).to_address).toEqual(
        Object.values(recipients).flat(),
      );
    },
  );
});

describe('MESSAGES_INDEX size and filename fields', () => {
  test('makes size_bytes and attachment_terms filterable', () => {
    expect(MESSAGES_INDEX.filterable).toEqual(
      expect.arrayContaining(['size_bytes', 'attachment_terms']),
    );
  });

  test('uses the raw MIME size, then the attachments total, then 0', () => {
    const size = (row) => MESSAGES_INDEX.toDocument({ id: 1, user_id: 2, ...row }).size_bytes;
    expect(size({ raw_size: 4000, attachment_bytes: '9000' })).toBe(4000);
    expect(size({ raw_size: null, attachment_bytes: '9000' })).toBe(9000);
    expect(size({ raw_size: null, attachment_bytes: null })).toBe(0);
    expect(size({})).toBe(0);
  });

  test('indexes full names, extensions and name words, lowercased', () => {
    expect(attachmentTerms(['Q3 Report.final.PDF', 'notes'])).toEqual([
      'q3 report.final.pdf',
      'pdf',
      'q3',
      'report',
      'final',
      'notes',
    ]);
    expect(attachmentTerms(null)).toEqual([]);
    expect(attachmentTerms(['', '  ', '.env'])).toEqual(['.env', 'env']);
    expect(MESSAGES_INDEX.toDocument({ id: 1, user_id: 2 }).attachment_terms).toEqual([]);
  });
});
