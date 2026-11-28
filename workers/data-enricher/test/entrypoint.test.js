import { describe, expect, test } from 'vitest';
import * as entrypoint from '../src/index.js';

describe('Cloudflare entrypoint', () => {
  test('exports only the Worker handler', () => {
    expect(Object.keys(entrypoint)).toEqual(['default']);
    // No cron of its own: every run arrives over HTTP (/run).
    expect(entrypoint.default).toEqual({ fetch: expect.any(Function) });
  });
});
