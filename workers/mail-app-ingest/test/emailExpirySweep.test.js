import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { captureHandledException } = vi.hoisted(() => ({ captureHandledException: vi.fn() }));
vi.mock('../src/sentry.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return { ...actual, captureHandledException };
});

import { purgeExpiredMail } from '../src/emailExpirySweep.js';

// Which mail expires is tested on PostgreSQL in
// migrations/__tests__/email-expiry.test.js; this covers the sweep around it.
const ENV = { HYPERDRIVE: { connectionString: 'postgres://user:pass@example/db' } };
const ROW = { id: '11111111-1111-4111-8111-111111111111' };

/** @param {unknown[]} results each a result set, or an Error to throw */
function createMockSql(...results) {
  const tx = vi.fn(async () => {
    const next = results.shift() ?? [];
    if (next instanceof Error) throw next;
    return next;
  });
  return {
    tx,
    begin: vi.fn((/** @type {any} */ work) => work(tx)),
    end: vi.fn().mockResolvedValue(undefined),
  };
}

describe('purgeExpiredMail', () => {
  /** @type {any} */
  let log;
  beforeEach(() => {
    captureHandledException.mockClear();
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    log.mockRestore();
  });

  it('reports how many it deleted and closes its client', async () => {
    const sql = createMockSql([], [], [ROW], [ROW]);
    await purgeExpiredMail(ENV, { createSql: () => sql });
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'expired_mail_purged', deleted: 1 }));
    expect(sql.end).toHaveBeenCalledOnce();
  });

  it('stops before deleting, silently, when nothing has expired', async () => {
    const sql = createMockSql([], [], []);
    await purgeExpiredMail(ENV, { createSql: () => sql });
    expect(sql.tx).toHaveBeenCalledTimes(3);
    expect(log).not.toHaveBeenCalled();
  });

  it('retries a dropped connection on a fresh client', async () => {
    vi.useFakeTimers();
    const first = createMockSql(new Error('Network connection lost.'));
    const second = createMockSql([], [], [ROW], [ROW]);
    const createSql = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const purge = purgeExpiredMail(ENV, { createSql });
    await vi.advanceTimersByTimeAsync(1000);
    await purge;
    expect(first.end).toHaveBeenCalledOnce();
    expect(captureHandledException).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'expired_mail_purged', deleted: 1 }));
  });

  it('logs and reports a failure without failing the tick', async () => {
    const error = new Error('boom');
    await expect(
      purgeExpiredMail(ENV, { createSql: () => createMockSql(error) }),
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({ event: 'expired_mail_purge_failed', error: 'boom' }),
    );
    expect(captureHandledException).toHaveBeenCalledWith('expired_mail_purge', error, [
      ENV.HYPERDRIVE.connectionString,
    ]);
  });

  it('reports a missing client factory', async () => {
    await purgeExpiredMail(ENV);
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'expired_mail_purge_misconfigured' }));
  });
});
