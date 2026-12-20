import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// postgres.js v4 hangs on database requests inside Cloudflare Workers. On
// 2026-12-17 every Worker was rolled back and #145 returned to v3. These tests
// keep a dependency bump from reintroducing it silently; see RUNBOOK.md,
// "postgres.js must stay on v3".

const readJson = (/** @type {string} */ path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

describe('postgres.js pin', () => {
  it('declares a v3 range in package.json', () => {
    const range = readJson('../package.json').dependencies.postgres;
    expect(
      range,
      'postgres.js must stay on v3 (RUNBOOK.md: "postgres.js must stay on v3")',
    ).toMatch(/^[\^~]?3\./);
  });

  it('has v3 installed', () => {
    const { version } = readJson('../node_modules/postgres/package.json');
    expect(
      version.split('.')[0],
      `postgres ${version} is installed, but v4 hangs on database requests in Workers. Stay on v3 (RUNBOOK.md: "postgres.js must stay on v3").`,
    ).toBe('3');
  });

  it('locks a v3 release', () => {
    const lock = readJson('../package-lock.json');
    const { version } = lock.packages['node_modules/postgres'];
    expect(version.split('.')[0], `package-lock.json resolves postgres ${version}`).toBe('3');
  });
});

describe('createSql settings that Workers depend on', () => {
  it('passes the Hyperdrive-safe driver options', async () => {
    vi.resetModules();
    const postgres = vi.fn(() => /** @type {any} */ (Object.assign(vi.fn(), { end: vi.fn() })));
    vi.doMock('postgres', () => ({ default: postgres }));
    const { createSql } = await import('./db.js');
    createSql('postgres://user:pw@db.example.com:5432/app');
    expect(postgres).toHaveBeenCalledWith(
      'postgres://user:pw@db.example.com:5432/app',
      expect.objectContaining({ prepare: false, max: 1, idle_timeout: 20, connect_timeout: 10 }),
    );
    // No driver TLS: Hyperdrive terminates it, and asking for it fails every connect.
    const options = /** @type {any} */ (postgres.mock.calls[0])[1];
    expect(options).not.toHaveProperty('ssl');
    // v4's `infer` option was part of the rolled-back upgrade.
    expect(options).not.toHaveProperty('infer');
    vi.doUnmock('postgres');
  });
});
