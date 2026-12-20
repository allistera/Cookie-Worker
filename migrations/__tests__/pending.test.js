import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(process.cwd(), 'migrations/pending.sh');

// Stand-in psql: logs its arguments, answers the table-exists probe with
// $TABLE_EXISTS, and the schema_migrations read with the filenames in
// $APPLIED, one per line, as \`psql -tA\` would. With no table the read fails
// as Postgres would.
const FAKE_PSQL = `#!/usr/bin/env bash
printf '%s\\n' "$@" >> "$PSQL_LOG"
if [[ "$*" == *"to_regclass('schema_migrations')"* ]]; then echo "$TABLE_EXISTS"; exit 0; fi
if [ "$TABLE_EXISTS" != t ]; then echo 'ERROR:  relation "schema_migrations" does not exist' >&2; exit 1; fi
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

  /**
   * @param {string} applied
   * @param {{databaseUrl?: string, tableExists?: boolean, args?: string[]}} [options]
   */
  function run(applied, { databaseUrl = 'postgres://fake', tableExists = true, args = [] } = {}) {
    const log = join(dir, 'psql.log');
    writeFileSync(log, '');
    const out = execFileSync('bash', [join(dir, 'pending.sh'), ...args], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        DATABASE_URL: databaseUrl,
        APPLIED: applied,
        TABLE_EXISTS: tableExists ? 't' : 'f',
        PSQL_LOG: log,
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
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
    const { args } = run('', {
      databaseUrl: 'postgres://u:p@host:5432/db?supa=base-pooler.x&sslmode=require',
    });
    expect(args.split('\n')[0]).toBe('postgres://u:p@host:5432/db?sslmode=require');
    expect(args).toContain('--single-transaction');
    expect(args).toContain('SET TRANSACTION READ ONLY;');
    expect(args).toContain('ON_ERROR_STOP=1');
    expect(args).not.toContain('to_regclass');
  });

  it('fails when schema_migrations is missing, unless told a fresh database is fine', () => {
    expect(() => run('', { tableExists: false })).toThrow();
    expect(run('', { tableExists: false, args: ['--allow-missing-table'] }).out).toBe(
      '0001_done.sql\n0002_new.sql\n0003_newer.sql\n',
    );
  });

  it('still reads what is applied when the flag is given and the table exists', () => {
    const { out, args } = run('0001_done.sql', { args: ['--allow-missing-table'] });
    expect(out).toBe('0002_new.sql\n0003_newer.sql\n');
    expect(args).toContain('to_regclass');
  });

  it('refuses an unknown argument', () => {
    expect(() => run('', { args: ['--everything'] })).toThrow();
  });
});
