import { beforeEach, describe, expect, test, vi } from 'vitest';
import { handleAiRetryBatch, queueAiRetry } from '../src/aiRetryQueue.js';

vi.mock('postgres', () => ({ default: vi.fn() }));
vi.mock('@sentry/cloudflare', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

/** @type {any} */
const postgres = (await import('postgres')).default;
/** @type {any} */
const sentry = await import('@sentry/cloudflare');

const CONNECTION = 'postgres://user:pass@example/db';

/** @param {Record<string, unknown>} [overrides] @returns {any} */
function env(overrides = {}) {
  return {
    HYPERDRIVE: { connectionString: CONNECTION },
    OPENAI_API_KEY: 'key',
    AI_RETRY_QUEUE: { send: vi.fn(async () => undefined) },
    ...overrides,
  };
}

const unsorted = {
  id: 'm1',
  message_id: '<one@example.com>',
  from_address: 'a@example.com',
  subject: 'Hi',
  body_text: 'Body',
  status: 'pending',
  enrichment_attempts: 0,
  idle: true,
};
const CLAIMS = {
  finished: { ...unsorted, status: 'completed' },
  busy: { ...unsorted, idle: false },
  claimed: unsorted,
};

/** @param {Record<string, unknown> | null} row @returns {any} */
function sqlWithRow(row) {
  /** @type {any} */
  const sql = vi.fn(async (strings) => (strings.join('?').includes('SELECT') && row ? [row] : []));
  sql.begin = vi.fn((/** @type {(tx: any) => unknown} */ callback) => callback(sql));
  sql.end = vi.fn(async () => undefined);
  return sql;
}

/** @param {any} [body] @returns {any} */
function queued(body = { messageUuid: 'm1' }) {
  return { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
}

/** @param {any[]} messages @returns {any} */
function batch(...messages) {
  return { queue: 'mail-ai-retry', messages };
}

function logged() {
  return vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(line));
}

beforeEach(() => {
  postgres.mockReset();
  sentry.captureException.mockReset();
  vi.spyOn(console, 'log').mockReset();
});

describe('queueAiRetry', () => {
  test('sends only the message id, delayed a minute', async () => {
    const bindings = env();
    await queueAiRetry(bindings, 'm1');
    expect(bindings.AI_RETRY_QUEUE.send).toHaveBeenCalledExactlyOnceWith(
      { messageUuid: 'm1' },
      { delaySeconds: 60 },
    );
  });

  test('sends nothing without an OpenAI key', async () => {
    const bindings = env({ OPENAI_API_KEY: undefined });
    await queueAiRetry(bindings, 'm1');
    expect(bindings.AI_RETRY_QUEUE.send).not.toHaveBeenCalled();
  });

  test('a failed send is reported and does not reject', async () => {
    const send = vi.fn(async () => {
      throw new Error('queue unavailable');
    });
    await expect(queueAiRetry(env({ AI_RETRY_QUEUE: { send } }), 'm1')).resolves.toBeUndefined();
    expect(logged()).toContainEqual(expect.objectContaining({ event: 'ai_retry_enqueue_failed' }));
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { service: 'mail-app-ingest', operation: 'ai_retry_enqueue' },
    });
  });
});

describe('handleAiRetryBatch', () => {
  test.each(
    /** @type {const} */ ([
      ['finished', null, 'ack'],
      ['busy', null, 'retry'],
      ['claimed', 'done', 'ack'],
      ['claimed', 'deferred', 'ack'],
      ['claimed', 'failed', 'retry'],
    ]),
  )('a %s message whose sorting ends %s gets %s', async (claim, outcome, expected) => {
    const sql = sqlWithRow(CLAIMS[claim]);
    postgres.mockReturnValue(sql);
    const enrich = vi.fn(async () => {
      // Sorting opens its own client, so the claim's must be closed by now.
      expect(sql.end).toHaveBeenCalledOnce();
      return /** @type {any} */ (outcome);
    });
    const message = queued();
    const bindings = env();

    await handleAiRetryBatch(batch(message), bindings, enrich);

    if (outcome) {
      expect(enrich).toHaveBeenCalledExactlyOnceWith(
        bindings,
        {
          messageId: '<one@example.com>',
          fromAddress: 'a@example.com',
          subject: 'Hi',
          bodyText: 'Body',
        },
        'm1',
      );
    } else {
      expect(enrich).not.toHaveBeenCalled();
    }
    if (expected === 'ack') {
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
    } else {
      expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 240 });
      expect(message.ack).not.toHaveBeenCalled();
    }
    expect(logged()).toContainEqual({ event: 'ai_retry', outcome: outcome ?? claim, attempt: 1 });
  });

  test('a message deleted before the retry is finished', async () => {
    postgres.mockReturnValue(sqlWithRow(null));
    const message = queued();
    await handleAiRetryBatch(batch(message), env(), vi.fn());
    expect(message.ack).toHaveBeenCalledOnce();
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  test('a database error retries the message and is reported', async () => {
    const sql = sqlWithRow(null);
    sql.begin.mockRejectedValue(new Error(`cannot connect to ${CONNECTION}`));
    postgres.mockReturnValue(sql);
    const message = queued();

    await handleAiRetryBatch(batch(message), env(), vi.fn());

    expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 240 });
    expect(sql.end).toHaveBeenCalledOnce();
    expect(sentry.captureException).toHaveBeenCalledOnce();
    const [error, context] = sentry.captureException.mock.calls[0];
    expect(context).toMatchObject({ tags: { operation: 'ai_retry' } });
    expect(`${error.message} ${JSON.stringify(context)}`).not.toContain(CONNECTION);
  });

  test('one failure does not redeliver the rest', async () => {
    postgres.mockImplementation(() => sqlWithRow(unsorted));
    const failing = queued({ messageUuid: 'm1' });
    const passing = queued({ messageUuid: 'm2' });
    const enrich = vi.fn(async (_env, _record, /** @type {string} */ uuid) =>
      uuid === 'm1' ? /** @type {const} */ ('failed') : /** @type {const} */ ('done'),
    );

    await handleAiRetryBatch(batch(failing, passing), env(), enrich);

    expect(failing.retry).toHaveBeenCalledOnce();
    expect(failing.ack).not.toHaveBeenCalled();
    expect(passing.ack).toHaveBeenCalledOnce();
    expect(passing.retry).not.toHaveBeenCalled();
  });

  test('a body without a message id is dropped', async () => {
    const message = queued({});
    await handleAiRetryBatch(batch(message), env(), vi.fn());
    expect(message.ack).toHaveBeenCalledOnce();
    expect(postgres).not.toHaveBeenCalled();
  });
});
