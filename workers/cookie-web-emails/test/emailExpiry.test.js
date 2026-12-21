import { describe, expect, test } from 'vitest';
import { getEmailExpiry, putEmailExpiry } from '../src/emailExpiry.js';
import { expectContract } from '../../../shared/test/contracts.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const NOW = 1_800_000_000;
const OFF = {
  code: { enabled: false, days: 1 },
  promotion: { enabled: false, days: 14 },
  other: { enabled: false, days: 7 },
};

/** A users row: reads return the stored settings, the UPDATE replaces them. */
function stubSql(/** @type {any} */ stored = null, exists = true) {
  /** @type {any} */
  const sql = async (
    /** @type {TemplateStringsArray} */ strings,
    /** @type {any[]} */ ...values
  ) => {
    const text = strings.join('?');
    sql.calls.push(text);
    if (text.includes('UPDATE users')) sql.stored = values[0].__pgJson;
    return exists ? [{ settings: sql.stored, now: NOW }] : [];
  };
  sql.calls = [];
  sql.stored = stored;
  sql.json = (/** @type {unknown} */ value) => ({ __pgJson: value });
  sql.begin = (/** @type {any} */ work) => work(sql);
  return sql;
}

describe('getEmailExpiry', () => {
  test.each([[null], ['on'], [{ code: 'yes', promotion: { enabled: 'true', days: 0 } }]])(
    'is off with the default days for unset or unusable settings (%j)',
    async (stored) => {
      const response = await getEmailExpiry(stubSql(stored), USER_ID);
      expect(expectContract('emails.expiry', await response.json())).toEqual({
        expiry: OFF,
        minDays: 1,
        maxDays: 365,
      });
    },
  );

  test('returns what is stored, without the timestamps', async () => {
    const code = { enabled: true, days: 3, enabledAt: 5, daysChangedAt: 6 };
    const response = await getEmailExpiry(stubSql({ code }), USER_ID);
    expect((await response.json()).expiry).toEqual({ ...OFF, code: { enabled: true, days: 3 } });
  });
});

describe('putEmailExpiry', () => {
  test('starts the clock of a type that is switched on', async () => {
    const sql = stubSql();
    const expiry = { ...OFF, code: { enabled: true, days: 2 } };
    const response = await putEmailExpiry(
      sql,
      USER_ID,
      expectContract('emails.expiry.update.request', { expiry }),
    );
    expect(expectContract('emails.expiry.update', await response.json())).toEqual({
      expiry,
      minDays: 1,
      maxDays: 365,
    });
    expect(sql.calls[0]).toContain('FOR UPDATE');
    expect(sql.stored.code).toEqual({
      enabled: true,
      days: 2,
      enabledAt: NOW,
      daysChangedAt: NOW,
    });
  });

  test('changing one type leaves the others’ clocks alone', async () => {
    const promotion = { enabled: true, days: 14, enabledAt: 5, daysChangedAt: 6 };
    const other = { enabled: true, days: 7, enabledAt: 5, daysChangedAt: 6 };
    const sql = stubSql({ promotion, other });
    await putEmailExpiry(sql, USER_ID, {
      expiry: {
        ...OFF,
        promotion: { enabled: true, days: 14 },
        other: { enabled: true, days: 2 },
      },
    });
    expect(sql.stored.promotion).toEqual(promotion);
    expect(sql.stored.other).toEqual({ ...other, days: 2, daysChangedAt: NOW });
  });

  test('a type left out is left as it is', async () => {
    const promotion = { enabled: true, days: 14, enabledAt: 5, daysChangedAt: 6 };
    const sql = stubSql({ promotion });
    const response = await putEmailExpiry(sql, USER_ID, {
      expiry: { code: { enabled: true, days: 1 } },
    });
    expect(sql.stored.promotion).toEqual(promotion);
    expect(sql.stored).not.toHaveProperty('other');
    expect((await response.json()).expiry).toEqual({
      ...OFF,
      code: { enabled: true, days: 1 },
      promotion: { enabled: true, days: 14 },
    });
  });

  test('a type left out keeps even values it cannot use', async () => {
    const promotion = { enabled: true, days: 'many', enabledAt: 'never' };
    const sql = stubSql({ promotion });
    await putEmailExpiry(sql, USER_ID, { expiry: { code: { enabled: true, days: 1 } } });
    expect(sql.stored.promotion).toEqual(promotion);
  });

  test('switching a type off and on again starts afresh', async () => {
    const sql = stubSql({ code: { enabled: true, days: 1, enabledAt: 5, daysChangedAt: 6 } });
    await putEmailExpiry(sql, USER_ID, { expiry: OFF });
    expect(sql.stored.code.enabled).toBe(false);
    await putEmailExpiry(sql, USER_ID, { expiry: { ...OFF, code: { enabled: true, days: 1 } } });
    expect(sql.stored.code.enabledAt).toBe(NOW);
  });

  test.each([
    [undefined],
    [{}],
    [{ expiry: {} }],
    [{ expiry: { codes: OFF.code } }],
    [{ expiry: { ...OFF, code: { enabled: 'yes', days: 1 } } }],
    [{ expiry: { ...OFF, code: { enabled: true, days: 0 } } }],
    [{ expiry: { ...OFF, code: { enabled: true, days: 366 } } }],
    [{ expiry: { ...OFF, code: { enabled: true, days: 1.5 } } }],
    [{ expiry: { ...OFF, code: { enabled: true, days: '1' } } }],
  ])('rejects %j', async (body) => {
    const sql = stubSql();
    expect((await putEmailExpiry(sql, USER_ID, body)).status).toBe(400);
    expect(sql.calls).toEqual([]);
  });

  test('answers 404 for an unknown user', async () => {
    expect((await putEmailExpiry(stubSql(null, false), USER_ID, { expiry: OFF })).status).toBe(404);
  });
});
