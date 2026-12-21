import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { expectContract } from '../test/contracts.js';
import { contracts, renderJsonSchemaBundle } from './index.js';

const ID = '11111111-1111-4111-8111-111111111111';
const AT = '2026-03-02T09:00:00.000Z';
const row = {
  id: ID,
  from_name: null,
  from_address: 'ada@example.com',
  recipients: { to: [{ address: 'me@example.com' }] },
  subject: 'Hello',
  snippet: null,
  sent_at: AT,
  is_unread: true,
  is_starred: false,
  is_sent: false,
  is_archived: false,
  scheduled_for: null,
  follow_up_at: null,
  spam_verdict: null,
  expires_at: null,
  has_ai_summary: null,
  has_html: false,
  has_attachments: false,
  labels: [],
  category: null,
};

describe('API contracts', () => {
  it('match the committed JSON Schema bundle (run `npm run contracts` after a change)', async () => {
    const committed = await readFile(
      new URL('../../contracts/api.schema.json', import.meta.url),
      'utf8',
    );
    expect(committed).toBe(renderJsonSchemaBundle());
  });

  it('describe a route each', () => {
    for (const [name, contract] of Object.entries(contracts)) {
      expect(contract.path, name).toMatch(/^(\/|\*$)/);
      expect(['request', 'response'], name).toContain(contract.kind);
    }
  });

  it('accept fields a client does not read, and refuse a missing or mistyped one it does', () => {
    expectContract('search.emails', { emails: [{ ...row, spam_score: 0.1 }] });
    const withoutExpiry = { ...row };
    delete (/** @type {Partial<typeof row>} */ (withoutExpiry).expires_at);
    expect(() => expectContract('search.emails', { emails: [withoutExpiry] })).toThrow(
      /emails\.0\.expires_at/,
    );
    expect(() =>
      expectContract('search.emails', { emails: [{ ...row, sent_at: 'yesterday' }] }),
    ).toThrow(/sent_at/);
  });
});
