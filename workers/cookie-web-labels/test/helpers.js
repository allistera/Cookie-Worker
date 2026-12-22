import { vi } from 'vitest';

/**
 * A postgres.js-shaped tagged-template mock. Each call to the returned `sql`
 * consumes the next queued result (FIFO) — tests queue results in the order
 * the handler under test is expected to issue queries. `sql.begin(callback)`
 * runs the callback with the same mock, so a transaction's queries draw from
 * the same queue as everything around it.
 *
 * @param {unknown[][]} results
 * @returns {any} Shaped like postgres.js's Sql, loosely typed so tests can
 *   pass it wherever the real thing is expected.
 */
export function createMockSql(results = []) {
  const queue = [...results];
  /** @type {{text: string, values: unknown[]}[]} */
  const calls = [];

  // Like postgres.js, a query runs only when awaited, so a fragment nested in
  // another query (never awaited itself) consumes no result. Its text is
  // inlined into the query that uses it.
  /** @type {any} */
  const sql = vi.fn((strings, ...values) => {
    const text = strings.reduce(
      (/** @type {string} */ out, /** @type {string} */ part, /** @type {number} */ i) =>
        out + (i ? (values[i - 1]?.mockFragment ?? '?') : '') + part,
      '',
    );
    const query = {
      mockFragment: text,
      /** @param {(value: unknown) => unknown} resolve @param {(error: unknown) => unknown} [reject] */
      then(resolve, reject) {
        calls.push({ text, values: values.filter((value) => !value?.mockFragment) });
        return Promise.resolve(queue.length ? queue.shift() : []).then(resolve, reject);
      },
    };
    return query;
  });
  sql.begin = vi.fn(async (/** @type {(sql: any) => unknown} */ callback) => callback(sql));
  sql.end = vi.fn(async () => undefined);
  sql.calls = calls;
  return sql;
}
