import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createTracingRecorder } from '../test/fixtures/tracing-recorder.js';

vi.mock('@sentry/cloudflare', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  setTag: vi.fn(),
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
const sentry = await import('@sentry/cloudflare');
const {
  captureHandledException,
  captureHandledMessage,
  createSentryOptions,
  createWorkerSentry,
  databaseErrorCode,
  redact,
  tagTrigger,
} = await import('./sentry.js');

const DSN = 'https://public@example.ingest.sentry.io/1';

/**
 * @param {Partial<import('@sentry/core').ErrorEvent>} [event]
 * @returns {any}
 */
function errorEvent(event = {}) {
  return { type: undefined, ...event };
}

beforeEach(() => {
  sentry.captureException.mockReset();
  sentry.setTag.mockReset();
  recorder.current = null;
});

describe('createSentryOptions', () => {
  test('stays disabled until a DSN is configured', () => {
    expect(createSentryOptions({ service: 'a-worker', env: {} })).toMatchObject({
      dsn: undefined,
      enabled: false,
      environment: 'production',
    });
    expect(
      createSentryOptions({
        service: 'a-worker',
        env: { SENTRY_DSN: DSN, SENTRY_ENVIRONMENT: 'staging' },
      }),
    ).toMatchObject({ dsn: DSN, enabled: true, environment: 'staging' });
  });

  test('opts out of every category of personal data', () => {
    expect(createSentryOptions({ service: 'a-worker', env: { SENTRY_DSN: DSN } })).toMatchObject({
      tracesSampleRate: 0,
      beforeSendMetric: expect.any(Function),
      attachStacktrace: false,
    });
    // toEqual, not toMatchObject: a category left out falls back to the
    // SDK's collect-by-default setting.
    expect(
      createSentryOptions({ service: 'a-worker', env: { SENTRY_DSN: DSN } }).dataCollection,
    ).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    });
  });

  test('strips request, user, and breadcrumbs and tags the service', () => {
    const { beforeSend } = createSentryOptions({ service: 'a-worker', env: { SENTRY_DSN: DSN } });

    expect(
      beforeSend?.(
        errorEvent({
          transaction: 'POST /run',
          request: { data: 'body' },
          user: { email: 'private@example.com' },
          breadcrumbs: [{ message: 'a query' }],
          tags: { existing: 'tag' },
        }),
        {},
      ),
    ).toMatchObject({
      // Multi-trigger Workers keep Sentry's own transaction name.
      transaction: 'POST /run',
      request: undefined,
      user: undefined,
      breadcrumbs: undefined,
      tags: { existing: 'tag', service: 'a-worker' },
    });
  });

  test('tags an uncaught database failure with its code', () => {
    const { beforeSend } = createSentryOptions({ service: 'a-worker', env: { SENTRY_DSN: DSN } });
    /** @param {any} event @param {any} hint */
    const tagsOf = (event, hint) => /** @type {any} */ (beforeSend?.(event, hint))?.tags;
    const timeout = Object.assign(new Error('canceling statement due to statement timeout'), {
      name: 'PostgresError',
      severity: 'ERROR',
      code: '57014',
    });

    expect(tagsOf(errorEvent(), { originalException: timeout })).toEqual({
      'db.error_code': '57014',
      service: 'a-worker',
    });
    expect(tagsOf(errorEvent(), { originalException: new Error('not the database') })).toEqual({
      service: 'a-worker',
    });
    // The tag a handled capture set itself is the one that stays.
    expect(
      tagsOf(errorEvent({ tags: { 'db.error_code': '40P01' } }), {
        originalException: new Error('sanitised copy'),
      }),
    ).toEqual({ 'db.error_code': '40P01', service: 'a-worker' });
  });

  test('renames the transaction for a single-trigger Worker', () => {
    const { beforeSend } = createSentryOptions({
      service: 'a-worker',
      env: { SENTRY_DSN: DSN },
      trigger: 'email',
    });

    expect(
      beforeSend?.(errorEvent({ transaction: 'Handle Email private@example.com' }), {}),
    ).toMatchObject({
      transaction: 'a-worker.email',
      tags: { service: 'a-worker', trigger: 'email' },
    });
  });

  test('lets a Worker drop its own expected events', () => {
    const { beforeSend } = createSentryOptions({
      service: 'a-worker',
      env: { SENTRY_DSN: DSN },
      beforeSend: (event) => (event.transaction === 'expected' ? null : event),
    });

    expect(beforeSend?.(errorEvent({ transaction: 'expected' }), {})).toBeNull();
    expect(beforeSend?.(errorEvent({ transaction: 'unexpected' }), {})).not.toBeNull();
  });

  // A `wrangler dev` session with a DSN in .dev.vars inherits the deployed
  // SENTRY_ENVIRONMENT and reported a missing local key as a production
  // failure (Sentry COOKIE-WEB-1B). Its bundle lives in .wrangler/tmp; a
  // deployed Worker's never does.
  test('drops events from a local wrangler dev bundle', () => {
    const { beforeSend } = createSentryOptions({ service: 'a-worker', env: { SENTRY_DSN: DSN } });
    const deployed = { filename: 'index.js', abs_path: 'index.js', function: 'scheduled' };
    const local = {
      filename: 'index.js',
      abs_path: '/Users/dev/Cookie-Worker/workers/a-worker/.wrangler/tmp/dev-efpyDJ/index.js',
      function: 'scheduled',
    };
    /** @param {object[]} frames */
    const failure = (frames) =>
      errorEvent({
        exception: { values: [{ type: 'Error', value: 'boom', stacktrace: { frames } }] },
      });

    expect(beforeSend?.(failure([deployed, local]), {})).toBeNull();
    expect(beforeSend?.(failure([deployed]), {})).not.toBeNull();
    expect(
      beforeSend?.(errorEvent({ exception: { values: [{ value: 'no frames' }] } }), {}),
    ).not.toBeNull();
  });
});

describe('databaseErrorCode', () => {
  test.each([
    [{ name: 'PostgresError', code: '23505' }, '23505'],
    [{ name: 'Error', severity: 'ERROR', code: '40P01' }, '40P01'],
    [{ code: 'CONNECT_TIMEOUT' }, 'CONNECT_TIMEOUT'],
    [{ code: 'CONNECTION_CLOSED' }, 'CONNECTION_CLOSED'],
  ])('reads %j as %s', (error, expected) => {
    expect(databaseErrorCode(error)).toBe(expected);
  });

  test.each([
    [{ name: 'Error', code: 'EPIPE' }],
    [{ name: 'Error', code: 'ECONNRESET' }],
    [{ name: 'PostgresError', code: 'not a sqlstate' }],
    [{ name: 'PostgresError', code: 23505 }],
    [new Error('plain')],
    ['a string'],
    [null],
    [undefined],
  ])('leaves %j untagged', (error) => {
    expect(databaseErrorCode(error)).toBeUndefined();
  });
});

describe('captureHandledException', () => {
  test('tags the service and operation', () => {
    captureHandledException('a-worker', 'flush', new Error('boom'), [], { attempt: 2 });

    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][0]).toMatchObject({ message: 'boom' });
    expect(sentry.captureException.mock.calls[0][1]).toEqual({
      tags: { service: 'a-worker', operation: 'flush' },
      extra: { attempt: 2 },
    });
  });

  test('tags a database failure with its code and carries it to the trace span', () => {
    recorder.current = createTracingRecorder();
    const error = Object.assign(new Error('deadlock detected'), {
      name: 'PostgresError',
      severity: 'ERROR',
      code: '40P01',
    });

    captureHandledException('a-worker', 'store', error);

    expect(sentry.captureException.mock.calls[0][1]).toEqual({
      tags: { service: 'a-worker', operation: 'store', 'db.error_code': '40P01' },
      extra: {},
    });
    expect(recorder.current.root.attributes).toEqual({
      'error.type': '40P01',
      'cookie.error.operation': 'store',
    });
  });

  test('removes secrets from the message and the stack, keeping the error name', () => {
    const error = new TypeError('connect postgres://user:pass@example/db failed');
    error.stack = 'TypeError: connect postgres://user:pass@example/db failed\n  at connect';

    captureHandledException('a-worker', 'store', error, ['postgres://user:pass@example/db']);

    const captured = sentry.captureException.mock.calls[0][0];
    expect(captured.name).toBe('TypeError');
    expect(captured.message).toBe('connect [redacted] failed');
    expect(captured.stack).not.toContain('postgres://user:pass@example/db');
    expect(captured.stack).toContain('at connect');
  });

  test('reports a thrown non-Error too', () => {
    captureHandledException('a-worker', 'store', 'plain failure');

    expect(sentry.captureException.mock.calls[0][0]).toMatchObject({ message: 'plain failure' });
  });

  test('attaches the scrubbed error to the traced invocation span', () => {
    recorder.current = createTracingRecorder();
    const error = Object.assign(new Error('push postgres://user:pass@example/db failed'), {
      code: 'ECONNRESET',
    });

    captureHandledException('a-worker', 'meili_sync', error, ['postgres://user:pass@example/db']);

    const { root } = recorder.current;
    expect(root.exceptions).toEqual([
      expect.objectContaining({ name: 'Error', message: 'push [redacted] failed' }),
    ]);
    expect(root.attributes).toEqual({
      'error.type': 'Error',
      'cookie.error.operation': 'meili_sync',
    });
    expect(JSON.stringify(root.exceptions)).not.toContain('pass@example');
  });
});

describe('captureHandledMessage', () => {
  test('reports an error-level message under its fingerprint, tagged by service and operation', () => {
    captureHandledMessage('mail-app-ingest', 'inbound_health', 'Inbound mail has gone quiet', {
      fingerprint: ['mail-app-ingest', 'inbound_health', 'stale-inbound'],
      extra: { age_hours: 13 },
    });
    expect(sentry.captureMessage).toHaveBeenCalledWith('Inbound mail has gone quiet', {
      level: 'error',
      fingerprint: ['mail-app-ingest', 'inbound_health', 'stale-inbound'],
      tags: { service: 'mail-app-ingest', operation: 'inbound_health' },
      extra: { age_hours: 13 },
    });
  });
});

describe('redact', () => {
  test('replaces every occurrence and ignores unset secrets', () => {
    expect(redact(new Error('token abc and abc again'), 'abc', undefined)).toBe(
      'token [redacted] and [redacted] again',
    );
  });
});

describe('tagTrigger', () => {
  test('tags the invocation so triggers stay distinguishable', () => {
    tagTrigger('scheduled');

    expect(sentry.setTag).toHaveBeenCalledExactlyOnceWith('trigger', 'scheduled');
  });
});

describe('createWorkerSentry', () => {
  const SECRET = 'postgres://user:pass@example/db';
  const env = { SENTRY_DSN: DSN, HYPERDRIVE: { connectionString: SECRET }, API_KEY: undefined };
  const reporting = createWorkerSentry({
    service: 'a-worker',
    /** @param {typeof env} workerEnv */
    secrets: (workerEnv) => [workerEnv.HYPERDRIVE.connectionString, workerEnv.API_KEY],
  });

  test('builds the shared options under the Worker name', () => {
    const options = reporting.createSentryOptions(env);
    expect(options).toMatchObject({ dsn: DSN, enabled: true, tracesSampleRate: 0 });
    expect(options.beforeSend?.(errorEvent(), {})).toMatchObject({ tags: { service: 'a-worker' } });
  });

  test('passes the trigger through and lays overrides over the shared options', () => {
    const beforeSendSpan = vi.fn();
    const options = createWorkerSentry({
      service: 'a-worker',
      secrets: () => [],
      trigger: 'email',
      overrides: { tracesSampleRate: 1, beforeSendSpan },
    }).createSentryOptions(env);
    expect(options.tracesSampleRate).toBe(1);
    expect(options.beforeSendSpan).toBe(beforeSendSpan);
    expect(options.dataCollection).toMatchObject({ userInfo: false });
    expect(options.beforeSend?.(errorEvent(), {})).toMatchObject({
      transaction: 'a-worker.email',
      tags: { service: 'a-worker', trigger: 'email' },
    });
  });

  test('reports under the Worker name with its secrets scrubbed', () => {
    reporting.captureHandledException('fetch', new Error(`connect ${SECRET} failed`), env, {
      path: '/x',
    });

    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.calls[0][0].message).toBe('connect [redacted] failed');
    expect(sentry.captureException.mock.calls[0][1]).toEqual({
      tags: { service: 'a-worker', operation: 'fetch' },
      extra: { path: '/x' },
    });
  });

  test('redacts the same secrets', () => {
    expect(reporting.redact(new Error(`bad ${SECRET}`), env)).toBe('bad [redacted]');
  });
});
