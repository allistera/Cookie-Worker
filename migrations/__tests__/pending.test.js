import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(process.cwd(), 'migrations/pending.sh');

// Stand-in psql: logs its arguments and answers the schema_migrations read
// with the filenames in $APPLIED, one per line, as `psql -tA` would.
const FAKE_PSQL = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$PSQL_LOG"
for applied in $APPLIED; do echo "$applied"; done
`;

describe('migrations/pending.sh', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-'));
    copyFileSync(SCRIPT, join(dir, 'pending.sh'));
    writeFileSync(join(dir, 'psql'), FAKE_PSQL);
    chmodSync(join(dir, 'psql'), 0o755);
    for (const name of ['0001_done.sql', '0002_new.sql', '0003_newer.sql', 'README.md']) {
      writeFileSync(join(dir, name), 'SELECT 1;\n');
    }
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** @param {string} applied @param {string} [databaseUrl] */
  function run(applied, databaseUrl = 'postgres://fake') {
    const log = join(dir, 'psql.log');
    const out = execFileSync('bash', [join(dir, 'pending.sh')], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        DATABASE_URL: databaseUrl,
        APPLIED: applied,
        PSQL_LOG: log,
      },
      encoding: 'utf8',
    });
    return { out, args: readFileSync(log, 'utf8') };
  }

  it('prints the migration files schema_migrations does not record, in order', () => {
    expect(run('0001_done.sql').out).toBe('0002_new.sql\n0003_newer.sql\n');
  });

  it('prints nothing when every file is recorded, and ignores non-migration files', () => {
    expect(run('0001_done.sql 0002_new.sql 0003_newer.sql 9999_elsewhere.sql').out).toBe('');
  });

  it('matches whole filenames only', () => {
    expect(run('0001_done.sql.bak 0002_new 0003_newer.sql').out).toBe(
      '0001_done.sql\n0002_new.sql\n',
    );
  });

  it('reads in one read-only transaction, without the Supabase pooler parameter', () => {
    const { args } = run('', 'postgres://u:p@host:5432/db?supa=base-pooler.x&sslmode=require');
    expect(args.split('\n')[0]).toBe('postgres://u:p@host:5432/db?sslmode=require');
    expect(args).toContain('--single-transaction');
    expect(args).toContain('SET TRANSACTION READ ONLY;');
    expect(args).toContain('ON_ERROR_STOP=1');
  });
});
