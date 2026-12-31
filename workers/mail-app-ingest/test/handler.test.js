import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import worker, {
  MAX_PARSE_BYTES,
  RECOVERY_BATCH_SIZE,
  isAutoForwardedFrom,
  isPermanentForwardError,
  isStoreTimeout,
  isTransientDbError,
  recoverPendingEnrichment,
  withTimeout,
} from '../src/worker.js';
import { MAX_ENRICHMENT_ATTEMPTS } from '../src/enrich.js';
import { simpleFixture, fakeMessage } from './helpers.js';
import { createTracingRecorder } from '../../../test/fixtures/tracing-recorder.js';

// One text part and one base64 PDF whose bytes decode to POSTER-MARKER.
const attachmentFixture = `From: Alice <alice@example.com>
To: Inbox <inbox@example.org>
Subject: With a file
Message-ID: <attachment@example.com>
Date: Wed, 08 Jul 2026 12:00:00 +0000
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: text/plain; charset=utf-8

See the attached file.
--b1
Content-Type: application/pdf; name="plan.pdf"
Content-Disposition: attachment; filename="plan.pdf"
Content-Transfer-Encoding: base64

UE9TVEVSLU1BUktFUg==
--b1--
`;

vi.mock('postgres', () => ({
  default: vi.fn(),
}));

// Search indexing is stubbed so its call can be asserted directly: the point
// of these tests is which paths reach it, not what it sends to Meilisearch
// (shared/meiliSync.test.js covers that).
const { syncMessageToMeili, syncMessagesToMeili } = vi.hoisted(() => ({
  syncMessageToMeili: vi.fn().mockResolvedValue(undefined),
  syncMessagesToMeili: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../shared/meiliSync.js', () => ({ syncMessageToMeili, syncMessagesToMeili }));

// The real parser, wrapped so one test can make it fail.
vi.mock('postal-mime', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return {
    default: { parse: vi.fn((/** @type {any[]} */ ...args) => actual.default.parse(...args)) },
  };
});

vi.mock('@sentry/cloudflare', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  withMonitor: vi.fn((_slug, callback) => callback()),
  withSentry: vi.fn((_options, handler) => handler),
}));

const recorder = vi.hoisted(() => ({ current: /** @type {any} */ (null) }));

vi.mock('cloudflare:workers', () => ({
  tracing: {
    getActiveSpan: () => recorder.current?.tracing.getActiveSpan(),
    /** @param {string} name */
    startSpan: (name) => recorder.current?.tracing.startSpan(name),
  },
}));

/** @type {any} */
const postgres = (await import('postgres')).default;
/** @type {any} */
const sentry = await import('@sentry/cloudflare');
/** @type {any} */
const PostalMime = (await import('postal-mime')).default;
const { createSentryOptions } = await import('../src/sentry.js');

afterEach(() => {
  vi.useRealTimers();
});

/**
 * @param {{outcome?: 'inserted' | 'duplicate', messageUuid?: string | null, quotaAllowed?: boolean}} [result]
 * @returns {any}
 */
function sqlReturning(result = { outcome: 'inserted', messageUuid: 'message-1' }) {
  /** @type {any} */
  const sql = vi.fn(async (strings) => {
    const text = strings.join('?');
    if (text.includes('LEFT JOIN message_ai')) return [{ status: 'pending', user_id: 'u' }];
    if (text.includes('INSERT INTO api_rate_limits'))
      return [{ allowed: result.quotaAllowed !== false }];
    if (text.includes('SELECT') && text.includes('FROM users')) {
      return [{ user_id: 'u', is_duplicate: result.outcome === 'duplicate', thread_id: null }];
    }
    if (text.includes('AS is_duplicate') && text.includes('AS thread_id')) {
      return [{ user_id: 'u', is_duplicate: result.outcome === 'duplicate', thread_id: null }];
    }
    if (text.includes('INSERT INTO messages') && text.includes('RETURNING')) {
      if (result.outcome === 'duplicate') return [];
      return [{ id: result.messageUuid ?? 'message-1' }];
    }
    return [];
  });
  sql.begin = vi.fn(async (callback) => {
    await callback(sql);
    return [];
  });
  sql.end = vi.fn(async () => undefined);
  // Mirrors postgres.js's sql.json: marks a value to be sent as a real jsonb
  // parameter instead of pre-stringifying it into a jsonb string scalar.
  sql.json = (value) => ({ __pgJson: value });
  return sql;
}

/**
 * @param {Record<string, unknown>} [overrides]
 * @returns {any}
 */
function env(overrides = {}) {
  return {
    HYPERDRIVE: { connectionString: 'postgres://user:pass@example/db' },
    FORWARD_TO: 'forward@example.com',
    OWNER_EMAIL: 'owner@example.com',
    AI_RETRY_QUEUE: { send: vi.fn(async () => undefined) },
    ...overrides,
  };
}

/**
 * @returns {any}
 */
function ctx() {
  return { waitUntil: vi.fn((promise) => promise.catch?.(() => undefined)) };
}

/**
 * @returns {any}
 */
function mockedFetch() {
  return fetch;
}

/** OpenAI's answer to a request it places in a region it does not serve. */
function blockedRegionResponse() {
  return {
    ok: false,
    status: 403,
    json: async () => ({
      error: {
        code: 'unsupported_country_region_territory',
        message: 'Country, region, or territory not supported',
      },
    }),
  };
}

/**
 * @returns {any}
 */
function mockedConsoleLog() {
  return console.log;
}

/** The id the store gave the message it inserted. @param {any} sql */
function storedMessageId(sql) {
  const [, id] = sql.mock.calls.find(([strings]) =>
    strings.join('?').includes('INSERT INTO messages'),
  );
  return id;
}

describe('email handler', () => {
  beforeEach(() => {
    postgres.mockReset();
    sentry.captureException.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          output_text: JSON.stringify({
            labels: [],
            spam_verdict: 'inbox',
            spam_score: 0.01,
            spam_reason: 'legitimate',
            priority: 'normal',
            category_id: null,
          }),
        }),
      })),
    );
  });

  test('stores and forwards exactly once', async () => {
    const sql = sqlReturning();
    postgres.mockReturnValue(sql);
    const message = fakeMessage(simpleFixture);
    await worker.email(message, env(), ctx());
    expect(message.forward).toHaveBeenCalledExactlyOnceWith('forward@example.com');
    expect(JSON.parse(mockedConsoleLog().mock.calls[0][0])).toMatchObject({
      event: 'stored',
      outcome: 'inserted',
    });
    expect(sql.end).toHaveBeenCalled();
  });

  // Gmail auto-forwards the owner's mail here, and FORWARD_TO is that same
  // Gmail mailbox. Sending its own mail back adds nothing there and is what
  // Gmail rate limited (421 4.7.28), so the handler threw and Gmail redelivered
  // a message Cookie already had.
  test('stores mail the forwarding mailbox auto-forwarded without sending it back', async () => {
    recorder.current = createTracingRecorder();
    try {
      const sql = sqlReturning();
      postgres.mockReturnValue(sql);
      const message = fakeMessage(simpleFixture, {
        from: 'Forward+caf_=inbox=example.org@example.com',
      });
      await worker.email(message, env(), ctx());
      expect(message.forward).not.toHaveBeenCalled();
      expect(messageFromLog('stored')).toMatchObject({ outcome: 'inserted' });
      expect(messageFromLog('forward_skipped_auto_forwarded')).toEqual({
        event: 'forward_skipped_auto_forwarded',
        message_id: expect.any(String),
      });
      expect(recorder.current.root.attributes).toMatchObject({
        'cookie.ingest.outcome': 'inserted',
        'cookie.forward.outcome': 'skipped_auto_forwarded',
      });
      expect(sql.end).toHaveBeenCalled();
    } finally {
      recorder.current = null;
    }
  });

  test('still forwards mail another mailbox auto-forwarded', async () => {
    postgres.mockReturnValue(sqlReturning());
    const message = fakeMessage(simpleFixture, {
      from: 'someone+caf_=inbox=example.org@example.com',
    });
    await worker.email(message, env(), ctx());
    expect(message.forward).toHaveBeenCalledExactlyOnceWith('forward@example.com');
  });

  test('looks the mailbox owner up once per delivery', async () => {
    const sql = sqlReturning();
    postgres.mockReturnValue(sql);
    await worker.email(fakeMessage(simpleFixture), env(), ctx());
    const statements = sql.mock.calls.map(([strings, ...values]) => ({
      text: strings.join('?'),
      values,
    }));
    expect(statements.filter(({ text }) => text.includes('FROM users'))).toHaveLength(1);
    // The store serialises on, and writes under, the id that one read returned.
    const lock = statements.find(({ text }) => text.includes('pg_advisory_xact_lock'));
    expect(lock?.values).toEqual(['u']);
  });

  test('records the ingest outcome on the trace without any identifier', async () => {
    recorder.current = createTracingRecorder();
    try {
      postgres.mockReturnValue(sqlReturning());
      await worker.email(fakeMessage(simpleFixture), env(), ctx());
      const { root } = recorder.current;
      expect(root.attributes).toEqual({
        'cookie.ingest.outcome': 'inserted',
        'cookie.ingest.attachments': 0,
        'cookie.ingest.attachments_skipped': 0,
        'cookie.ingest.truncated': false,
        'cookie.forward.outcome': 'forwarded',
      });
      // No Message-ID, address or subject from the fixture reaches the span.
      expect(JSON.stringify(root)).not.toMatch(/@example|Subject/u);
    } finally {
      recorder.current = null;
    }
  });

  test('stores and forwards mail when the AI budget is exhausted', async () => {
    const sql = sqlReturning({ quotaAllowed: false });
    postgres.mockReturnValue(sql);
    const message = fakeMessage(simpleFixture);
    const pending = [];
    await worker.email(
      message,
      env({ OPENAI_API_KEY: 'key' }),
      /** @type {any} */ ({ waitUntil: (promise) => pending.push(promise) }),
    );
    await Promise.all(pending);
    expect(message.forward).toHaveBeenCalledExactlyOnceWith('forward@example.com');
    expect(message.setReject).not.toHaveBeenCalled();
    expect(mockedFetch()).not.toHaveBeenCalled();
    expect(messageFromLog('stored')).toMatchObject({ outcome: 'inserted' });
  });

  test('configures private Sentry error monitoring for email invocations', () => {
    const options = createSentryOptions(
      env({
        SENTRY_DSN: 'https://public@example.ingest.sentry.io/1',
        SENTRY_ENVIRONMENT: 'production',
      }),
    );

    expect(options).toMatchObject({
      dsn: 'https://public@example.ingest.sentry.io/1',
      environment: 'production',
      tracesSampleRate: 0,
      attachStacktrace: false,
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpBodies: [],
        httpHeaders: { request: false, response: false },
        urlQueryParams: false,
        graphQL: { document: false, variables: false },
        genAI: { inputs: false, outputs: false },
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false,
      },
      beforeSend: expect.any(Function),
    });

    const beforeSend = /** @type {NonNullable<typeof options.beforeSend>} */ (options.beforeSend);
    expect(
      beforeSend(
        {
          type: undefined,
          transaction: 'Handle Email private@example.com',
          request: { data: 'email body' },
          user: { email: 'private@example.com' },
          tags: { existing: 'tag' },
        },
        {},
      ),
    ).toMatchObject({
      transaction: 'mail-app-ingest.email',
      request: undefined,
      user: undefined,
      tags: {
        existing: 'tag',
        service: 'mail-app-ingest',
        trigger: 'email',
      },
    });
  });

  test('drops unhandled transient forward errors so MTA retries are not Sentry noise', () => {
    const options = createSentryOptions(
      env({ SENTRY_DSN: 'https://public@example.ingest.sentry.io/1' }),
    );
    const beforeSend = /** @type {NonNullable<typeof options.beforeSend>} */ (options.beforeSend);
    const transientMessage =
      'could not send email: Temporary Unknown error: transient error (421): 4.7.28 Gmail has detected an unusual rate of unsolicited mail';

    // The intentional rethrow for MTA retry must not report as a crash.
    expect(
      beforeSend(
        /** @type {any} */ ({
          exception: {
            values: [
              {
                type: 'Error',
                value: transientMessage,
                mechanism: { type: 'auto.faas.cloudflare.email', handled: false },
              },
            ],
          },
        }),
        {},
      ),
    ).toBeNull();

    // Explicitly captured (handled) events keep flowing even with the same text.
    expect(
      beforeSend(
        /** @type {any} */ ({
          exception: {
            values: [
              {
                type: 'Error',
                value: transientMessage,
                mechanism: { type: 'generic', handled: true },
              },
            ],
          },
        }),
        {},
      ),
    ).not.toBeNull();

    // Permanent SMTP failures and unknown crashes still report.
    expect(
      beforeSend(
        /** @type {any} */ ({
          exception: {
            values: [
              {
                type: 'Error',
                value: 'could not send email: Unknown error: permanent error (550): rejected',
                mechanism: { type: 'auto.faas.cloudflare.email', handled: false },
              },
            ],
          },
        }),
        {},
      ),
    ).not.toBeNull();
    expect(
      beforeSend(
        /** @type {any} */ ({
          exception: {
            values: [
              { type: 'TypeError', value: 'x is not a function', mechanism: { handled: false } },
            ],
          },
        }),
        {},
      ),
    ).not.toBeNull();
  });

  test('does not forward when storage fails so the MTA retries', async () => {
    const sql = sqlReturning();
    sql.begin = vi.fn(async () => {
      throw new Error('boom');
    });
    postgres.mockReturnValue(sql);
    const message = fakeMessage(simpleFixture);
    const context = ctx();
    await expect(worker.email(message, env(), context)).rejects.toThrow('boom');
    expect(message.forward).not.toHaveBeenCalled();
    expect(JSON.parse(mockedConsoleLog().mock.calls[0][0])).toMatchObject({
      event: 'store_failed',
    });
    // Hard failure: no late-store waitUntil — only sql.end cleanup.
    expect(context.waitUntil).toHaveBeenCalledOnce();
    expect(sql.end).toHaveBeenCalled();
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][0]).toMatchObject({ message: 'boom' });
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { service: 'mail-app-ingest', operation: 'store' },
      extra: { raw_size: expect.any(Number) },
    });
  });

  // COOKIE-WEB-9: Hyperdrive failed to open its connection to the origin on
  // the first query; a fresh client got through.
  test('retries the first query on a fresh client when Hyperdrive cannot reach the origin', async () => {
    const failing = sqlReturning();
    failing.mockRejectedValueOnce(
      new Error(
        'could not initialize upstream: Failed to connect to upstream using TLS: failed to establishing a TLS connection',
      ),
    );
    const healthy = sqlReturning();
    postgres.mockReturnValueOnce(failing).mockReturnValue(healthy);
    const message = fakeMessage(simpleFixture);
    const context = ctx();
    await worker.email(message, env(), context);
    expect(message.forward).toHaveBeenCalledOnce();
    expect(messageFromLog('store_connection_retried')).toEqual({
      event: 'store_connection_retried',
    });
    expect(messageFromLog('stored')).toMatchObject({ outcome: 'inserted' });
    expect(failing.end).toHaveBeenCalled();
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  test('skips parse and store for oversized messages but still forwards', async () => {
    const message = fakeMessage('', { rawSize: MAX_PARSE_BYTES + 1 });
    await worker.email(message, env(), ctx());
    expect(postgres).not.toHaveBeenCalled();
    expect(message.forward).toHaveBeenCalledOnce();
    expect(JSON.parse(mockedConsoleLog().mock.calls[0][0])).toMatchObject({
      event: 'store_skipped_oversize',
    });
  });

  // Cookie stores nothing for an oversized message, but the mailbox that
  // auto-forwarded it still holds the original.
  test('does not send an oversized message back to the mailbox that auto-forwarded it', async () => {
    const message = fakeMessage('', {
      rawSize: MAX_PARSE_BYTES + 1,
      from: 'forward+caf_=inbox=example.org@example.com',
    });
    await worker.email(message, env(), ctx());
    expect(postgres).not.toHaveBeenCalled();
    expect(message.forward).not.toHaveBeenCalled();
    expect(messageFromLog('forward_skipped_auto_forwarded')).toEqual({
      event: 'forward_skipped_auto_forwarded',
    });
  });

  test('forwards and accepts a message over the MIME boundary limit without storing it', async () => {
    const raw = `${simpleFixture}\n${'--b\n'.repeat(2001)}`;
    const message = fakeMessage(raw);
    await worker.email(message, env(), ctx());
    expect(postgres).not.toHaveBeenCalled();
    expect(message.forward).toHaveBeenCalledOnce();
    expect(messageFromLog('store_skipped_mime_parts')).toMatchObject({ boundary_lines: 2001 });
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  // The same bytes break the parser on every redelivery, so a retry would
  // only end in a bounce with the mailbox never getting its copy.
  test('reports, forwards and accepts a message the parser cannot read', async () => {
    PostalMime.parse.mockRejectedValueOnce(new Error('unreadable MIME'));
    const message = fakeMessage(simpleFixture);
    await worker.email(message, env(), ctx());
    expect(postgres).not.toHaveBeenCalled();
    expect(message.forward).toHaveBeenCalledExactlyOnceWith('forward@example.com');
    expect(messageFromLog('store_skipped_parse_failed')).toMatchObject({
      error: 'unreadable MIME',
      raw_size: message.rawSize,
    });
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { service: 'mail-app-ingest', operation: 'parse' },
    });
  });

  // With no file bucket every upload fails before any bytes leave the Worker, so
  // the report is the only trace of the attachment and must name it by index.
  test('reports each failed attachment upload with its message id and index, never its bytes', async () => {
    postgres.mockReturnValue(sqlReturning());
    const message = fakeMessage(attachmentFixture);
    await worker.email(message, env(), ctx());
    expect(message.forward).toHaveBeenCalledOnce();
    expect(sentry.captureException).toHaveBeenCalledOnce();
    const [error, options] = sentry.captureException.mock.calls[0];
    expect(error.message).toBe('File storage is not configured');
    expect(options).toMatchObject({
      tags: { service: 'mail-app-ingest', operation: 'attachment_upload' },
      extra: { message_id: '<attachment@example.com>', attachment_index: 0 },
    });
    expect(JSON.stringify(sentry.captureException.mock.calls)).not.toContain('POSTER-MARKER');
    expect(JSON.stringify(mockedConsoleLog().mock.calls)).not.toContain('POSTER-MARKER');
  });

  // The connection can drop after the commit, so a failed store says nothing
  // about whether the email, and its files, were kept.
  test.each([
    ['deletes the files of an email that was not stored', 'missing', 1],
    ['keeps the files of an email that was stored after all', 'stored', 0],
    ['keeps the files when the database cannot say', 'unreachable', 0],
  ])('%s', async (_name, state, deletions) => {
    const sql = sqlReturning();
    sql.begin.mockRejectedValueOnce(new Error('connection closed'));
    const store = sql.getMockImplementation();
    sql.mockImplementation(async (/** @type {any} */ strings) => {
      if (strings.join('?').includes('AS stored')) {
        if (state === 'unreachable') throw new Error('still down');
        return [{ stored: state === 'stored' }];
      }
      return store(strings);
    });
    sql.begin.mockImplementation(async (/** @type {any} */ callback) => callback(sql));
    postgres.mockReturnValue(sql);
    const FILES = { put: vi.fn(async () => undefined), delete: vi.fn(async () => undefined) };
    const context = ctx();

    await expect(
      worker.email(fakeMessage(attachmentFixture), env({ FILES }), context),
    ).rejects.toThrow('connection closed');
    await Promise.allSettled(
      context.waitUntil.mock.calls.map((/** @type {any[]} */ [promise]) => promise),
    );

    expect(FILES.put).toHaveBeenCalledOnce();
    expect(FILES.delete).toHaveBeenCalledTimes(deletions);
  });

  test('does not log bodies or connection strings on failure', async () => {
    postgres.mockImplementation(() => {
      throw new Error('bad postgres://user:pass@example/db');
    });
    await expect(worker.email(fakeMessage(simpleFixture), env(), ctx())).rejects.toThrow();
    const logged = mockedConsoleLog()
      .mock.calls.map((call) => call[0])
      .join('\n');
    expect(logged).not.toContain('simple message body');
    expect(logged).not.toContain('postgres://user:pass@example/db');
    expect(logged).toContain('database connection string is not valid');
    const captured = sentry.captureException.mock.calls[0][0];
    expect(captured.message).not.toContain('postgres://user:pass@example/db');
    expect(captured.stack).not.toContain('postgres://user:pass@example/db');
  });

  test('hands a slow store to waitUntil and rethrows so the MTA retries', async () => {
    vi.useFakeTimers();
    const slow = new Promise((resolve) => setTimeout(() => resolve([]), 6000));
    /** @type {any} */
    const sql = vi.fn(async (strings) => {
      if (strings.join('?').includes('INSERT INTO api_rate_limits')) return [{ allowed: true }];
      if (strings.join('?').includes('SELECT'))
        return [{ user_id: 'u', is_duplicate: false, thread_id: null }];
      if (strings.join('?').includes('RETURNING')) return [{ id: 'message-1' }];
      return [];
    });
    sql.begin = vi.fn(() => slow);
    sql.end = vi.fn(async () => undefined);
    postgres.mockReturnValue(sql);
    const context = ctx();
    const message = fakeMessage(simpleFixture);
    const run = worker.email(message, env(), context);
    const settled = expect(run).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5000);
    await settled;
    expect(message.forward).not.toHaveBeenCalled();
    expect(context.waitUntil).toHaveBeenCalled();
    expect(messageFromLog('store_failed')).toMatchObject({ event: 'store_failed' });
    vi.useRealTimers();
  });

  // COOKIE-WEB-Q: a slow store commits moments later in waitUntil, so the
  // timeout alone is not worth an alert; only a late store that fails is.
  test('reports a store timeout only when the late store fails', async () => {
    vi.useFakeTimers();
    for (const lateOutcome of ['commits', 'fails']) {
      vi.mocked(sentry.captureException).mockClear();
      const late = new Promise((resolve, reject) =>
        setTimeout(
          () => (lateOutcome === 'commits' ? resolve([]) : reject(new Error('late boom'))),
          6000,
        ),
      );
      late.catch(() => undefined);
      /** @type {any} */
      const sql = vi.fn(async (strings) => {
        if (strings.join('?').includes('INSERT INTO api_rate_limits')) return [{ allowed: true }];
        if (strings.join('?').includes('SELECT'))
          return [{ user_id: 'u', is_duplicate: false, thread_id: null }];
        return [];
      });
      sql.begin = vi.fn(() => late);
      sql.end = vi.fn(async () => undefined);
      postgres.mockReturnValue(sql);
      const context = ctx();
      const run = worker.email(fakeMessage(simpleFixture), env(), context);
      const settled = expect(run).rejects.toThrow('store timed out');
      await vi.advanceTimersByTimeAsync(5000);
      await settled;
      expect(sentry.captureException).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1000);
      await Promise.allSettled(context.waitUntil.mock.calls.map(([p]) => p));
      if (lateOutcome === 'commits') {
        expect(sentry.captureException).not.toHaveBeenCalled();
      } else {
        expect(sentry.captureException).toHaveBeenCalledOnce();
      }
    }
    vi.useRealTimers();
  });

  test('runs AI enrichment after a late store insert when OPENAI_API_KEY is set', async () => {
    vi.useFakeTimers();
    /** @type {(value?: unknown) => void} */
    let releaseBegin = () => undefined;
    const gate = new Promise((resolve) => {
      releaseBegin = resolve;
    });
    /** @type {any} */
    const sql = vi.fn(async (strings) => {
      if (strings.join('?').includes('INSERT INTO api_rate_limits')) return [{ allowed: true }];
      if (strings.join('?').includes('SELECT'))
        return [{ user_id: 'u', is_duplicate: false, thread_id: null }];
      if (strings.join('?').includes('RETURNING')) return [{ id: 'message-1' }];
      return [];
    });
    sql.begin = vi.fn(async (callback) => {
      await gate;
      await callback(sql);
      return [];
    });
    sql.end = vi.fn(async () => undefined);
    sql.json = (value) => ({ __pgJson: value });
    postgres.mockReturnValue(sql);

    /** @type {Promise<unknown>[]} */
    const pending = [];
    /** @type {any} */
    const context = {
      waitUntil: vi.fn((promise) => {
        pending.push(promise);
        return promise;
      }),
    };

    const bindings = env({ OPENAI_API_KEY: 'key' });
    const run = worker.email(fakeMessage(simpleFixture), bindings, context);
    const settled = expect(run).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5000);
    await settled;
    expect(messageFromLog('store_failed')).toMatchObject({ event: 'store_failed' });
    expect(mockedFetch()).not.toHaveBeenCalled();
    // Nothing is committed yet, so there is nothing to look at again.
    expect(bindings.AI_RETRY_QUEUE.send).not.toHaveBeenCalled();

    releaseBegin();
    await Promise.all(pending);
    expect(messageFromLog('stored_late')).toMatchObject({
      event: 'stored_late',
      outcome: 'inserted',
    });
    expect(bindings.AI_RETRY_QUEUE.send).toHaveBeenCalledExactlyOnceWith(
      { messageUuid: storedMessageId(sql) },
      { delaySeconds: 60 },
    );
    expect(mockedFetch()).toHaveBeenCalledTimes(1);
    expect(sql.end).toHaveBeenCalled();
    vi.useRealTimers();
  });

  test('lets forward failures propagate for MTA retry', async () => {
    const sql = sqlReturning();
    postgres.mockReturnValue(sql);
    const message = fakeMessage(simpleFixture);
    message.forward.mockRejectedValueOnce(new Error('forward failed'));
    await expect(worker.email(message, env(), ctx())).rejects.toThrow('forward failed');
    expect(sql.end).toHaveBeenCalled();
  });

  // The MTA retry after a transient forward error finds a duplicate, so it
  // would never index or classify the message: both are scheduled first.
  test('schedules indexing and classification before a transient forward failure', async () => {
    syncMessageToMeili.mockClear();
    postgres.mockReturnValue(sqlReturning());
    const message = fakeMessage(simpleFixture);
    message.forward.mockRejectedValueOnce(new Error('transient error (421)'));
    const context = ctx();

    await expect(worker.email(message, env({ OPENAI_API_KEY: 'key' }), context)).rejects.toThrow(
      'transient error (421)',
    );

    expect(context.waitUntil).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(mockedFetch()).toHaveBeenCalledTimes(1));
    expect(syncMessageToMeili).toHaveBeenCalled();
  });

  test('logs transient forward failures before rethrowing for MTA retry', async () => {
    postgres.mockReturnValue(sqlReturning());
    const message = fakeMessage(simpleFixture);
    message.forward.mockRejectedValueOnce(
      new Error(
        'could not send email: Temporary Unknown error: transient error (421): 4.7.28 Gmail has detected an unusual rate of unsolicited mail',
      ),
    );
    await expect(worker.email(message, env(), ctx())).rejects.toThrow('transient error (421)');
    expect(messageFromLog('forward_failed_transient')).toMatchObject({
      event: 'forward_failed_transient',
      message_id: expect.any(String),
    });
  });

  // Cloudflare refuses to forward mail that failed SPF, DKIM, or DMARC. That
  // is the sender's doing and the message is still stored and classified, so
  // it is logged but not reported (Sentry COOKIE-WEB-9).
  test('logs but does not report a forward refused for an unauthenticated sender', async () => {
    postgres.mockReturnValue(sqlReturning());
    const message = fakeMessage(simpleFixture);
    message.forward.mockRejectedValueOnce(
      new Error('non-authenticated emails cannot be forwarded'),
    );
    await worker.email(message, env(), ctx());
    expect(messageFromLog('forward_failed_permanent')).toMatchObject({
      event: 'forward_failed_permanent',
    });
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  // Gmail refuses the forwarded copy of spam at SMTP. The message is stored
  // (and usually already blocked in Cookie), so the refusal is logged but not
  // reported (Sentry COOKIE-WEB-1T).
  test.each(['inserted', 'duplicate'])(
    'logs but does not report a forward Gmail refused as spam after storage is %s',
    async (outcome) => {
      postgres.mockReturnValue(
        sqlReturning({
          outcome: outcome === 'inserted' ? 'inserted' : 'duplicate',
          messageUuid: outcome === 'inserted' ? 'm1' : null,
        }),
      );
      const message = fakeMessage(simpleFixture);
      message.forward.mockRejectedValueOnce(
        new Error(
          'could not send email: Permanent Unknown error: permanent error (550): 5.7.1 [104.30.8.134      12] Gmail has detected that this message is likely unsolicited mail. To reduce the amount of spam sent to Gmail, this message has been blocked. For more information, go to https://support.google.com/mail/?p=UnsolicitedMessageError - gsmtp',
        ),
      );
      await worker.email(message, env(), ctx());
      expect(message.forward).toHaveBeenCalledOnce();
      expect(messageFromLog('forward_failed_permanent')).toMatchObject({
        event: 'forward_failed_permanent',
      });
      expect(sentry.captureException).not.toHaveBeenCalled();
    },
  );

  test('logs but does not report a forward Gmail refused under the sender’s DMARC policy', async () => {
    postgres.mockReturnValue(sqlReturning({ outcome: 'inserted', messageUuid: 'm1' }));
    const message = fakeMessage(simpleFixture);
    message.forward.mockRejectedValueOnce(
      new Error(
        "could not send email: Permanent Unknown error: permanent error (550): 5.7.26 Unauthenticated email from example.com is not accepted due to domain's DMARC policy. Please contact the administrator of example.com domain if this was a legitimate mail.",
      ),
    );
    await worker.email(message, env(), ctx());
    expect(messageFromLog('forward_failed_permanent')).toBeTruthy();
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  test('swallows and reports other permanent forward errors for duplicates', async () => {
    postgres.mockReturnValue(sqlReturning({ outcome: 'duplicate', messageUuid: null }));
    const message = fakeMessage(simpleFixture);
    message.forward.mockRejectedValueOnce(new Error('destination address not verified'));
    await worker.email(message, env(), ctx());
    expect(messageFromLog('forward_failed_permanent')).toMatchObject({
      event: 'forward_failed_permanent',
    });
    // An unverified destination is a configuration fault worth an alert.
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { operation: 'forward' },
      extra: { permanent: true },
    });
  });

  test.each(['inserted', 'duplicate'])(
    'accepts a permanently rejected SMTP forward after storage is %s, retaining its alert',
    async (outcome) => {
      postgres.mockReturnValue(
        sqlReturning({
          outcome: outcome === 'inserted' ? 'inserted' : 'duplicate',
          messageUuid: outcome === 'inserted' ? 'm1' : null,
        }),
      );
      const message = fakeMessage(simpleFixture);
      const error = new Error(
        'could not send email: Permanent Unknown error: permanent error (550): 5.7.1 [104.30.8.134      12] Gmail has detected that this message is likely suspicious due to the very low reputation of the sending domain',
      );
      message.forward.mockRejectedValueOnce(error);
      await worker.email(message, env(), ctx());
      expect(message.forward).toHaveBeenCalledOnce();
      expect(messageFromLog('forward_failed_permanent')).toMatchObject({
        event: 'forward_failed_permanent',
      });
      expect(sentry.captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: error.message, name: error.name }),
        expect.objectContaining({
          tags: expect.objectContaining({ operation: 'forward' }),
          extra: expect.objectContaining({ permanent: true }),
        }),
      );
    },
  );

  test('still rethrows a permanent SMTP forward refusal when no stored copy exists', async () => {
    const message = fakeMessage('', { rawSize: MAX_PARSE_BYTES + 1 });
    message.forward.mockRejectedValueOnce(
      new Error('could not send email: Permanent Unknown error: permanent error (550): rejected'),
    );
    await expect(worker.email(message, env(), ctx())).rejects.toThrow('permanent error (550)');
    expect(message.forward).toHaveBeenCalledOnce();
    expect(postgres).not.toHaveBeenCalled();
  });

  test('rethrows permanent forward errors when storage also failed', async () => {
    const sql = sqlReturning();
    sql.begin = vi.fn(async () => {
      throw new Error('boom');
    });
    postgres.mockReturnValue(sql);
    const message = fakeMessage(simpleFixture);
    message.forward.mockRejectedValueOnce(
      new Error('non-authenticated emails cannot be forwarded'),
    );
    await expect(worker.email(message, env(), ctx())).rejects.toThrow('boom');
    expect(message.forward).not.toHaveBeenCalled();
  });

  test('schedules AI enrichment only for inserted rows when OPENAI_API_KEY is set', async () => {
    const sql = sqlReturning();
    postgres.mockReturnValue(sql);
    const context = ctx();
    await worker.email(fakeMessage(simpleFixture), env({ OPENAI_API_KEY: 'key' }), context);
    expect(context.waitUntil).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(mockedFetch()).toHaveBeenCalledTimes(1));
  });

  // Indexing used to sit behind `env.OPENAI_API_KEY` alongside classification.
  // A rotated or missing key then stopped new mail being searchable at all,
  // which was survivable when Meilisearch was one leg of three and is not now.
  test('indexes an inserted message even without OPENAI_API_KEY', async () => {
    syncMessageToMeili.mockClear();
    postgres.mockReturnValue(sqlReturning());

    await worker.email(fakeMessage(simpleFixture), env(), ctx());

    await vi.waitFor(() => expect(syncMessageToMeili).toHaveBeenCalledOnce());
    expect(typeof syncMessageToMeili.mock.calls[0][2]).toBe('string');
    // ...and still runs no classification, which genuinely does need the key.
    expect(mockedFetch()).not.toHaveBeenCalled();
  });

  test('skips AI enrichment for duplicates and missing API keys', async () => {
    postgres.mockReturnValue(sqlReturning({ outcome: 'duplicate', messageUuid: null }));
    await worker.email(fakeMessage(simpleFixture), env({ OPENAI_API_KEY: 'key' }), ctx());
    expect(mockedFetch()).not.toHaveBeenCalled();

    postgres.mockReturnValue(sqlReturning());
    await worker.email(fakeMessage(simpleFixture), env(), ctx());
    expect(mockedFetch()).not.toHaveBeenCalled();
  });

  test('re-indexes after classification only when classification wrote something', async () => {
    syncMessageToMeili.mockClear();
    postgres.mockReturnValue(sqlReturning());
    const pending = [];
    const context = /** @type {any} */ ({ waitUntil: (promise) => pending.push(promise) });

    await worker.email(fakeMessage(simpleFixture), env({ OPENAI_API_KEY: 'key' }), context);
    await Promise.all(pending);
    // Once at ingest, once after classification changed labels/verdict.
    expect(syncMessageToMeili).toHaveBeenCalledTimes(2);
    // The ingest push only enqueues, so classification is not held behind up
    // to 20s of task polling; the classified push waits so it can stamp.
    expect(syncMessageToMeili.mock.calls[0][3]).toEqual({ waitForTask: false });
    expect(syncMessageToMeili.mock.calls[1][3]).toBeUndefined();

    syncMessageToMeili.mockClear();
    pending.length = 0;
    const completed = sqlReturning();
    const respond = completed.getMockImplementation();
    completed.mockImplementation(async (strings, ...values) =>
      strings.join('?').includes('LEFT JOIN message_ai')
        ? [{ status: 'completed', spam_verdict: 'inbox', user_id: 'u' }]
        : respond(strings, ...values),
    );
    postgres.mockReturnValue(completed);

    await worker.email(fakeMessage(simpleFixture), env({ OPENAI_API_KEY: 'key' }), context);
    await Promise.all(pending);
    // Already classified: the ingest push is still current.
    expect(syncMessageToMeili).toHaveBeenCalledOnce();
  });

  test('AI enrichment failures are swallowed inside waitUntil', async () => {
    mockedFetch().mockRejectedValueOnce(new Error('classification broke'));
    postgres.mockReturnValue(sqlReturning());
    await worker.email(fakeMessage(simpleFixture), env({ OPENAI_API_KEY: 'key' }), ctx());
    await vi.waitFor(() =>
      expect(messageFromLog('ai_enrichment_failed')).toMatchObject({
        event: 'ai_enrichment_failed',
      }),
    );
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { service: 'mail-app-ingest', operation: 'ai_enrichment' },
    });
  });

  // COOKIE-WEB-1C: OpenAI refuses calls made while handling mail from a
  // server in a region it does not serve. The row is left for the recovery
  // cron, so the email handler logs the deferral instead of reporting it.
  test('logs but does not report a classification OpenAI refuses for a blocked region', async () => {
    mockedFetch().mockResolvedValueOnce(blockedRegionResponse());
    postgres.mockReturnValue(sqlReturning());
    const pending = [];
    await worker.email(
      fakeMessage(simpleFixture),
      env({ OPENAI_API_KEY: 'key' }),
      /** @type {any} */ ({ waitUntil: (promise) => pending.push(promise) }),
    );
    await Promise.all(pending);

    expect(messageFromLog('ai_enrichment_deferred')).toMatchObject({
      reason: 'blocked_region',
      message_id: '<simple@example.com>',
    });
    expect(mockedFetch()).toHaveBeenCalledOnce();
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  test('queues a retry check for a stored message', async () => {
    const sql = sqlReturning();
    postgres.mockReturnValue(sql);
    const bindings = env({ OPENAI_API_KEY: 'key' });
    await worker.email(fakeMessage(simpleFixture), bindings, ctx());
    expect(bindings.AI_RETRY_QUEUE.send).toHaveBeenCalledExactlyOnceWith(
      { messageUuid: storedMessageId(sql) },
      { delaySeconds: 60 },
    );
  });

  // The sender's redelivery finds a duplicate, so this is the only chance.
  test('queues the check even when forwarding then fails', async () => {
    postgres.mockReturnValue(sqlReturning());
    const message = fakeMessage(simpleFixture);
    message.forward.mockRejectedValueOnce(new Error('transient error (421)'));
    const bindings = env({ OPENAI_API_KEY: 'key' });
    await expect(worker.email(message, bindings, ctx())).rejects.toThrow('transient error (421)');
    expect(bindings.AI_RETRY_QUEUE.send).toHaveBeenCalledOnce();
  });

  test('queues no retry check for a duplicate', async () => {
    postgres.mockReturnValue(sqlReturning({ outcome: 'duplicate', messageUuid: null }));
    const bindings = env({ OPENAI_API_KEY: 'key' });
    await worker.email(fakeMessage(simpleFixture), bindings, ctx());
    expect(messageFromLog('stored')).toMatchObject({ outcome: 'duplicate' });
    expect(bindings.AI_RETRY_QUEUE.send).not.toHaveBeenCalled();
  });

  test('stores, forwards and sorts when the queue is down', async () => {
    postgres.mockReturnValue(sqlReturning());
    const message = fakeMessage(simpleFixture);
    const context = ctx();
    const send = vi.fn(async () => {
      throw new Error('queue unavailable');
    });
    await worker.email(message, env({ OPENAI_API_KEY: 'key', AI_RETRY_QUEUE: { send } }), context);
    await Promise.all(context.waitUntil.mock.calls.map(([p]) => p));
    expect(send).toHaveBeenCalledOnce();
    expect(messageFromLog('stored')).toMatchObject({ outcome: 'inserted' });
    expect(message.forward).toHaveBeenCalledOnce();
    expect(mockedFetch()).toHaveBeenCalledOnce();
  });
});

describe('AI sorting retry queue', () => {
  beforeEach(() => {
    postgres.mockReset();
    sentry.captureException.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  /** @param {boolean} [quotaAllowed] */
  function unsortedMessage(quotaAllowed = true) {
    const sql = sqlReturning({ outcome: 'inserted', messageUuid: 'message-1', quotaAllowed });
    // The claim is the first transaction; the classification's comes after it.
    sql.begin.mockImplementationOnce(async (/** @type {(tx: any) => unknown} */ callback) =>
      callback(
        vi.fn(async () => [
          {
            id: 'message-1',
            message_id: '<stuck@example.com>',
            from_address: 'a@b.com',
            subject: 'Hi',
            body_text: 'Body',
            status: 'pending',
            enrichment_attempts: 0,
            idle: true,
          },
        ]),
      ),
    );
    postgres.mockReturnValue(sql);
    return { body: { messageUuid: 'message-1' }, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  }

  /** @param {any} message */
  function deliver(message) {
    return worker.queue(
      /** @type {any} */ ({ queue: 'mail-ai-retry', messages: [message] }),
      env({ OPENAI_API_KEY: 'key' }),
    );
  }

  test('sorts a message left pending', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          output_text: JSON.stringify({
            labels: [],
            spam_verdict: 'inbox',
            spam_score: 0.01,
            spam_reason: 'legitimate',
            priority: 'normal',
            category_id: null,
          }),
        }),
      })),
    );
    const message = unsortedMessage();
    await deliver(message);
    expect(mockedFetch()).toHaveBeenCalledOnce();
    expect(messageFromLog('ai_enriched')).toMatchObject({ message_id: '<stuck@example.com>' });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  // No sender triggers the queue, so as on the cron this refusal is unexpected.
  test('retries and reports a blocked-region refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => blockedRegionResponse()),
    );
    const message = unsortedMessage();
    await deliver(message);
    expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 240 });
    expect(message.ack).not.toHaveBeenCalled();
    expect(sentry.captureException).toHaveBeenCalledOnce();
  });

  test('leaves a message to the cron when the AI budget is spent', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const message = unsortedMessage(false);
    await deliver(message);
    expect(mockedFetch()).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });
});

describe('scheduled recovery', () => {
  beforeEach(() => {
    postgres.mockReset();
    sentry.captureException.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  // No sender triggers the cron, so the refusal the email handler defers is
  // unexpected here and is reported like any other enrichment failure.
  test('reports a blocked-region refusal met by the recovery sweep', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => blockedRegionResponse()),
    );
    const sql = sqlReturning();
    sql.begin = vi.fn(async () => [
      {
        id: 'message-1',
        message_id: '<stuck@example.com>',
        from_address: 'a@b.com',
        subject: 'Hi',
        body_text: 'Body',
      },
    ]);
    postgres.mockReturnValue(sql);

    await recoverPendingEnrichment(env({ OPENAI_API_KEY: 'key' }));

    expect(messageFromLog('ai_enrichment_failed')).toMatchObject({
      message_id: '<stuck@example.com>',
    });
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { service: 'mail-app-ingest', operation: 'ai_enrichment' },
    });
  });

  test('schedules a sweep for durable pending enrichment rows', async () => {
    const sql = sqlReturning();
    postgres.mockReturnValue(sql);
    const context = ctx();
    await worker.scheduled(/** @type {any} */ ({}), env({ OPENAI_API_KEY: 'key' }), context);
    // Recovery of classification, search drift, spam and draft retention, and
    // the notification-event purge run independently, so one failure cannot
    // stop another — but under one waitUntil the handler itself awaits, so the
    // cron invocation outlives them.
    expect(context.waitUntil).toHaveBeenCalledOnce();
    expect(sql.end).toHaveBeenCalled();
    const recoveryQuery = sql.mock.calls
      .map((call) => call[0].join('?'))
      .find((query) => query.includes('FROM message_ai'));
    expect(recoveryQuery).toContain("ai.status IN ('pending', 'failed')");
    // Rows past the attempt cap stay failed instead of spending AI budget forever.
    expect(recoveryQuery).toContain('ai.enrichment_attempts < ?');
    const recoveryCall = sql.mock.calls.find((call) => call[0].join('?') === recoveryQuery);
    expect(recoveryCall.slice(1)).toContain(MAX_ENRICHMENT_ATTEMPTS);
    // The stale held-task release runs in the same tick.
    expect(
      sql.mock.calls.some((call) => call[0].join('?').includes('FROM rule_task_followups f')),
    ).toBe(true);
    expect(recoveryQuery).not.toContain('embedding');
    expect(recoveryCall.slice(1)).toContain(RECOVERY_BATCH_SIZE);
  });

  test('retries a transient connection failure with a fresh client', async () => {
    vi.useFakeTimers();
    const firstSql = sqlReturning();
    firstSql.begin = vi.fn(async () => {
      throw Object.assign(new Error('Failed to connect to database: timeout'), {
        code: 'CONNECT_TIMEOUT',
      });
    });
    const secondSql = sqlReturning();
    postgres.mockReturnValueOnce(firstSql).mockReturnValueOnce(secondSql);

    const recovery = recoverPendingEnrichment(env({ OPENAI_API_KEY: 'key' }));
    await vi.advanceTimersByTimeAsync(1000);
    await recovery;

    expect(postgres).toHaveBeenCalledTimes(2);
    expect(firstSql.end).toHaveBeenCalledOnce();
    expect(secondSql.end).toHaveBeenCalledOnce();
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  test('captures a persistent recovery connection failure once', async () => {
    vi.useFakeTimers();
    const error = Object.assign(new Error('Failed to connect to database'), {
      code: '08006',
    });
    const clients = [sqlReturning(), sqlReturning(), sqlReturning()];
    for (const sql of clients) {
      sql.begin = vi.fn(async () => {
        throw error;
      });
    }
    postgres
      .mockReturnValueOnce(clients[0])
      .mockReturnValueOnce(clients[1])
      .mockReturnValueOnce(clients[2]);

    const recovery = recoverPendingEnrichment(env({ OPENAI_API_KEY: 'key' }));
    await vi.advanceTimersByTimeAsync(3000);
    await recovery;

    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { service: 'mail-app-ingest', operation: 'ai_recovery' },
    });
    // The owner's address is personal data and stays out of Sentry.
    expect(JSON.stringify(sentry.captureException.mock.calls[0][1])).not.toContain('owner_email');
    expect(clients.every((sql) => sql.end.mock.calls.length === 1)).toBe(true);
  });
});

describe('scheduled monitoring', () => {
  beforeEach(() => {
    postgres.mockReset();
    sentry.captureException.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  test('checks each cron schedule in under its own stable monitor', async () => {
    postgres.mockReturnValue(sqlReturning());
    await worker.scheduled(
      /** @type {any} */ ({ cron: '*/15 * * * *' }),
      env({ OPENAI_API_KEY: 'key' }),
      ctx(),
    );
    expect(sentry.withMonitor).toHaveBeenLastCalledWith(
      'mail-app-ingest-sweeps',
      expect.any(Function),
      {
        schedule: { type: 'crontab', value: '*/15 * * * *' },
        checkinMargin: 5,
        maxRuntime: 10,
        timezone: 'UTC',
      },
    );

    await worker.scheduled(/** @type {any} */ ({ cron: '7,22,37,52 * * * *' }), env(), ctx());
    expect(sentry.withMonitor).toHaveBeenLastCalledWith(
      'mail-app-ingest-workspace-search-drift',
      expect.any(Function),
      expect.objectContaining({ schedule: { type: 'crontab', value: '7,22,37,52 * * * *' } }),
    );
  });

  test('runs the database health checks on the sweep schedule only', async () => {
    /** @param {any} sql */
    const readActivity = (sql) =>
      sql.mock.calls.some((/** @type {any[]} */ call) =>
        call[0].join('?').includes('pg_stat_activity'),
      );

    const sweeps = sqlReturning();
    postgres.mockReturnValue(sweeps);
    await worker.scheduled(
      /** @type {any} */ ({ cron: '*/15 * * * *' }),
      env({ OPENAI_API_KEY: 'key' }),
      ctx(),
    );
    expect(readActivity(sweeps)).toBe(true);

    const workspace = sqlReturning();
    postgres.mockReturnValue(workspace);
    await worker.scheduled(/** @type {any} */ ({ cron: '7,22,37,52 * * * *' }), env(), ctx());
    expect(readActivity(workspace)).toBe(false);
  });

  // A health check that throws must not stop the ingest sweeps. The failing query
  // here is the stale-inbound check; the recovery sweep must still run.
  test('still runs the ingest sweeps when a health check throws', async () => {
    const base = sqlReturning();
    /** @type {any} */
    const sql = vi.fn(async (strings, ...values) => {
      if (strings.join('?').includes('max(m.created_at)')) throw new Error('health query failed');
      return base(strings, ...values);
    });
    sql.begin = base.begin;
    sql.end = base.end;
    sql.json = base.json;
    postgres.mockReturnValue(sql);

    await expect(
      worker.scheduled(
        /** @type {any} */ ({ cron: '*/15 * * * *' }),
        env({ OPENAI_API_KEY: 'key' }),
        ctx(),
      ),
    ).resolves.toBeUndefined();

    const ranRecovery = base.mock.calls.some((call) =>
      call[0].join('?').includes("ai.status IN ('pending', 'failed')"),
    );
    expect(ranRecovery).toBe(true);
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][1]).toMatchObject({
      tags: { service: 'mail-app-ingest', operation: 'inbound_health' },
      extra: { check: 'stale_inbound' },
    });
  });
});

describe('helpers', () => {
  test('withTimeout rejects after budget', async () => {
    await expect(withTimeout(new Promise(() => undefined), 1)).rejects.toThrow('store timed out');
  });

  test('isStoreTimeout matches budget errors only', () => {
    expect(isStoreTimeout(new Error('store timed out after 5000ms'))).toBe(true);
    expect(isStoreTimeout(new Error('boom'))).toBe(false);
  });

  test('isTransientDbError matches connection failures only', () => {
    expect(isTransientDbError(Object.assign(new Error('database down'), { code: '08001' }))).toBe(
      true,
    );
    expect(isTransientDbError(new Error('write CONNECTION_CLOSED db:5432'))).toBe(true);
    // Statement and fetch timeouts are not dropped connections; retrying them
    // would double the load on an already slow database.
    expect(isTransientDbError(new Error('write timed out'))).toBe(false);
    expect(
      isTransientDbError(Object.assign(new Error('canceling statement'), { code: '57014' })),
    ).toBe(false);
    expect(isTransientDbError(new Error('Network connection lost.'))).toBe(true);
    expect(isTransientDbError(new Error('syntax error'))).toBe(false);
  });

  test.each([
    ['owner+caf_=inbox=example.org@gmail.com', 'owner@gmail.com', true],
    ['Owner+caf_=inbox=example.org@GMAIL.com', 'owner@gmail.com', true],
    ['owner+caf_=inbox=example.org@gmail.com', 'OWNER@gmail.com', true],
    // Another account's auto-forward, a plain plus address, and the mailbox
    // writing directly are all ordinary senders.
    ['other+caf_=inbox=example.org@gmail.com', 'owner@gmail.com', false],
    ['owner+caf_=inbox=example.org@example.com', 'owner@gmail.com', false],
    ['owner+news@gmail.com', 'owner@gmail.com', false],
    ['owner@gmail.com', 'owner@gmail.com', false],
    ['owner+caf_=inbox=example.org@gmail.com', '', false],
    ['owner+caf_=inbox=example.org@gmail.com', undefined, false],
    [undefined, 'owner@gmail.com', false],
  ])('isAutoForwardedFrom(%s, %s) is %s', (envelopeFrom, mailbox, expected) => {
    expect(isAutoForwardedFrom(envelopeFrom, mailbox)).toBe(expected);
  });

  test.each([
    ['could not send email: Permanent Unknown error: permanent error (550): rejected', true],
    ['could not send email: Unknown error: permanent error (552): too large', true],
    ['could not send email: Temporary Unknown error: transient error (421): retry later', false],
    ['could not send email: Unknown error: permanent error (450): retry later', false],
    ['permanent error (550): rejected', false],
    ['could not initialize upstream: Failed to connect using TLS', false],
  ])('classifies only explicit permanent SMTP 5xx refusals: %s', (message, expected) => {
    expect(isPermanentForwardError(new Error(message))).toBe(expected);
  });

  test('isTransientForwardError matches SMTP 4xx forward errors only', async () => {
    const { isTransientForwardError } = await import('../src/sentry.js');
    expect(
      isTransientForwardError(
        new Error(
          'could not send email: Temporary Unknown error: transient error (421): 4.7.28 Gmail has detected an unusual rate of unsolicited mail',
        ),
      ),
    ).toBe(true);
    expect(
      isTransientForwardError(
        new Error('could not send email: Unknown error: transient error (451): try again later'),
      ),
    ).toBe(true);
    expect(
      isTransientForwardError(
        new Error('could not send email: Unknown error: permanent error (550): rejected'),
      ),
    ).toBe(false);
    expect(isTransientForwardError(new Error('transient error (421)'))).toBe(false);
    expect(isTransientForwardError(new Error('boom'))).toBe(false);
    expect(isTransientForwardError('not an error')).toBe(false);
  });
});

/**
 * @param {string} event
 */
function messageFromLog(event) {
  const line = mockedConsoleLog()
    .mock.calls.map((/** @type {unknown[]} */ call) => call[0])
    .find((entry) => typeof entry === 'string' && entry.includes(`"event":"${event}"`));
  return JSON.parse(/** @type {string} */ (line));
}
