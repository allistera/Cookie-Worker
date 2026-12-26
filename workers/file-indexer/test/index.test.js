import { beforeEach, describe, expect, test, vi } from 'vitest';

const createSql = vi.fn(/** @param {any[]} _args */ (..._args) => ({ id: 'sql' }));
const endSql = vi.fn(/** @param {any[]} _args */ async (..._args) => undefined);
const processBatch = vi.fn();

vi.mock('../../../shared/db.js', () => ({
  createSql: (...args) => createSql(...args),
  endSql: (...args) => endSql(...args),
}));
vi.mock('../src/assets.js', () => ({ engines: {} }));
vi.mock('../src/extract.js', () => ({ extract: vi.fn() }));
vi.mock('../src/jobs.js', () => ({
  processBatch: (...args) => processBatch(...args),
}));

const { default: worker, isIndexableObjectEvent } = await import('../src/index.js');

const send = vi.fn(/** @param {any[]} _args */ async (..._args) => undefined);
const env = /** @type {any} */ ({
  HYPERDRIVE: { connectionString: 'postgres://stub' },
  FILES: {},
  FILE_INDEX_QUEUE: { send },
});

function message(body, attempts = 1) {
  return {
    body,
    attempts,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  processBatch.mockResolvedValue({ processed: 0, failed: 0, needsContinuation: false });
});

describe('file-indexer queue consumer', () => {
  test('skips document image uploads without opening Postgres', async () => {
    const image = message({ object: { key: 'documents/user-1/photo.png' } });
    await worker.queue(/** @type {any} */ ({ messages: [image] }), env);
    expect(image.ack).toHaveBeenCalledOnce();
    expect(image.retry).not.toHaveBeenCalled();
    expect(createSql).not.toHaveBeenCalled();
    expect(processBatch).not.toHaveBeenCalled();
  });

  test('acknowledges upload events once a batch processes work', async () => {
    processBatch.mockResolvedValueOnce({ processed: 1, failed: 0, needsContinuation: false });
    const upload = message({ object: { key: 'user-1/file-uuid' } });
    const image = message({ object: { key: 'documents/user-1/photo.png' } });

    await worker.queue(/** @type {any} */ ({ messages: [upload, image] }), env);

    expect(createSql).toHaveBeenCalledWith('postgres://stub');
    expect(processBatch).toHaveBeenCalledOnce();
    expect(endSql).toHaveBeenCalledOnce();
    expect(upload.ack).toHaveBeenCalledOnce();
    expect(upload.retry).not.toHaveBeenCalled();
    expect(image.ack).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  test('enqueues a continuation when a batch yields early', async () => {
    processBatch.mockResolvedValueOnce({ processed: 1, failed: 0, needsContinuation: true });
    const upload = message({ object: { key: 'user-1/scan.pdf' } });

    await worker.queue(/** @type {any} */ ({ messages: [upload] }), env);

    expect(upload.ack).toHaveBeenCalledOnce();
    expect(endSql).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith({ continuation: true }, { delaySeconds: 1 });
  });

  test('acks empty continuation events without commit-race retry', async () => {
    const cont = message({ continuation: true }, 1);
    await worker.queue(/** @type {any} */ ({ messages: [cont] }), env);
    expect(cont.ack).toHaveBeenCalledOnce();
    expect(cont.retry).not.toHaveBeenCalled();
  });

  test('keeps processing when continuation enqueue fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    processBatch.mockResolvedValueOnce({ processed: 1, failed: 0, needsContinuation: true });
    send.mockRejectedValueOnce(new Error('queue down'));
    const upload = message({ object: { key: 'user-1/scan.pdf' } });

    await worker.queue(/** @type {any} */ ({ messages: [upload] }), env);

    expect(upload.ack).toHaveBeenCalledOnce();
    expect(consoleError).toHaveBeenCalledOnce();
    consoleError.mockRestore();
  });

  test('retries once when no pending row is visible yet, then acks on second attempt', async () => {
    const first = message({ object: { key: 'user-1/file-uuid' } }, 1);
    const second = message({ object: { key: 'mail-attachments/hash/0' } }, 2);

    await worker.queue(/** @type {any} */ ({ messages: [first, second] }), env);

    expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 15 });
    expect(first.ack).not.toHaveBeenCalled();
    expect(second.ack).toHaveBeenCalledOnce();
    expect(second.retry).not.toHaveBeenCalled();
  });

  test('retries once on transient batch error and always closes sql', async () => {
    processBatch.mockRejectedValueOnce(new Error('db reset'));
    const first = message({ object: { key: 'user-1/file-uuid' } }, 1);
    const second = message({ object: { key: 'user-1/other-uuid' } }, 2);

    await worker.queue(/** @type {any} */ ({ messages: [first, second] }), env);

    expect(endSql).toHaveBeenCalledOnce();
    expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 15 });
    expect(second.ack).toHaveBeenCalledOnce();
  });

  test('classifies R2 object keys conservatively', () => {
    expect(isIndexableObjectEvent({ object: { key: 'documents/u/a.png' } })).toBe(false);
    expect(isIndexableObjectEvent({ object: { key: 'user-1/abc' } })).toBe(true);
    expect(isIndexableObjectEvent({ object: { key: 'mail-attachments/h/0' } })).toBe(true);
    expect(isIndexableObjectEvent({ continuation: true })).toBe(true);
    expect(isIndexableObjectEvent(null)).toBe(true);
  });
});
