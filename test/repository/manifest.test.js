import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'jsonc-parser';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  checkHealth,
  deployWorkers,
  formatSummary,
  githubSecretNames,
  loadManifest,
  publicBaseUrls,
  secretPayload,
  selectWorkers,
  versionLabels,
} from '../../scripts/deploy.mjs';

const ROOT = new URL('../../', import.meta.url);
const read = (relative) => readFile(new URL(relative, ROOT), 'utf8');

describe('workers/manifest.json', () => {
  test('lists every Worker directory exactly once, under its Wrangler name', async () => {
    const workers = await loadManifest();
    const directories = (await readdir(new URL('workers/', ROOT), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(workers.map(({ name }) => name).sort()).toEqual(directories);
    for (const { name } of workers) {
      expect(parse(await read(`workers/${name}/wrangler.jsonc`)).name).toBe(name);
    }
  });

  test('keeps the file in deploy order', async () => {
    const { workers } = JSON.parse(await read('workers/manifest.json'));
    const tiers = workers.map(({ tier }) => tier);
    expect(tiers).toEqual([...tiers].sort((left, right) => left - right));
  });

  test('gives each Worker with a custom domain its /health there, and the rest none', async () => {
    for (const { name, healthUrl } of await loadManifest()) {
      const config = parse(await read(`workers/${name}/wrangler.jsonc`));
      const domains = (config.routes ?? [])
        .filter((route) => route.custom_domain)
        .map((route) => route.pattern);
      if (domains.length === 0) expect(healthUrl, name).toBeNull();
      else
        expect(
          domains.map((domain) => `https://${domain}/health`),
          name,
        ).toContain(healthUrl);
    }
  });

  test('deploys a Worker only after every Worker whose entrypoint it binds', async () => {
    const workers = await loadManifest();
    const tier = Object.fromEntries(workers.map((worker) => [worker.name, worker.tier]));
    for (const worker of workers) {
      for (const dependency of worker.entrypointDependencies) {
        expect(tier[dependency], `${worker.name} binds ${dependency}`).toBeLessThan(worker.tier);
      }
    }
  });

  test('passes every GitHub secret the manifest names to the deploy step', async () => {
    const workflow = await read('.github/workflows/deploy.yml');
    for (const name of githubSecretNames(await loadManifest())) {
      expect(workflow, name).toContain(`${name}: \${{ secrets.${name} }}`);
    }
  });

  test('never both synchronizes and leaves alone the same secret', async () => {
    for (const worker of await loadManifest()) {
      const synced = Object.keys(worker.secrets);
      for (const name of Object.keys(worker.unsyncedSecrets ?? {})) {
        expect(synced, worker.name).not.toContain(name);
      }
    }
  });

  test('workers/workers.json matches the manifest', async () => {
    expect(JSON.parse(await read('workers/workers.json'))).toEqual(
      publicBaseUrls(await loadManifest()),
    );
  });
});

describe('manifest validation', () => {
  const directories = [];
  afterEach(async () => {
    await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function repository(workerNames, manifestWorkers) {
    const root = await mkdtemp(path.join(tmpdir(), 'cookie-manifest-'));
    directories.push(root);
    for (const name of workerNames) {
      await mkdir(path.join(root, 'workers', name, 'src'), { recursive: true });
      await writeFile(
        path.join(root, 'workers', name, 'wrangler.jsonc'),
        JSON.stringify({ name, main: 'src/index.js' }),
      );
      await writeFile(path.join(root, 'workers', name, 'src/index.js'), 'export default {};\n');
    }
    await writeFile(
      path.join(root, 'workers', 'manifest.json'),
      JSON.stringify({ workers: manifestWorkers }),
    );
    return root;
  }

  const entry = (name, tier = 1) => ({ name, tier, healthUrl: null, secrets: {} });

  test('rejects a Worker directory missing from the manifest', async () => {
    const root = await repository(['alpha', 'beta'], [entry('alpha')]);
    await expect(loadManifest(root)).rejects.toThrow('workers/manifest.json is missing: beta');
  });

  test('rejects a manifest entry with no directory', async () => {
    const root = await repository(['alpha'], [entry('alpha'), entry('gamma')]);
    await expect(loadManifest(root)).rejects.toThrow('Manifest lists "gamma"');
  });

  test('sorts by tier, keeping manifest order within a tier', async () => {
    const root = await repository(
      ['alpha', 'beta', 'gamma'],
      [entry('gamma', 2), entry('beta', 1), entry('alpha', 1)],
    );
    expect((await loadManifest(root)).map(({ name }) => name)).toEqual(['beta', 'alpha', 'gamma']);
  });
});

const worker = (name, overrides = {}) => ({
  name,
  tier: 1,
  healthUrl: null,
  secrets: {},
  entrypointDependencies: [],
  ...overrides,
});

describe('deploy plan', () => {
  test('selects one Worker or all, and rejects an unknown one', () => {
    const workers = [worker('a'), worker('b')];
    expect(selectWorkers(workers, 'all')).toBe(workers);
    expect(selectWorkers(workers, 'b')).toEqual([workers[1]]);
    expect(() => selectWorkers(workers, 'c')).toThrow('Unknown worker "c"');
  });

  test('maps Worker secrets from their GitHub secrets and refuses empty ones', () => {
    const send = worker('send', {
      secrets: { SCHEDULED_SEND_FLUSH_TOKEN: 'COOKIE_WEB_FLUSH_TOKEN', SENTRY_DSN: 'SENTRY_DSN' },
    });
    expect(secretPayload(send, { COOKIE_WEB_FLUSH_TOKEN: 't', SENTRY_DSN: 'd' })).toEqual({
      SCHEDULED_SEND_FLUSH_TOKEN: 't',
      SENTRY_DSN: 'd',
    });
    expect(() => secretPayload(send, { SENTRY_DSN: 'd', COOKIE_WEB_FLUSH_TOKEN: '' })).toThrow(
      'SCHEDULED_SEND_FLUSH_TOKEN (COOKIE_WEB_FLUSH_TOKEN)',
    );
  });

  test('tags versions with the commit', () => {
    expect(versionLabels({ sha: '0123456789abcdef0123', runId: '42' })).toEqual([
      '--tag',
      '0123456789ab',
      '--message',
      '0123456789abcdef0123 Deploy run 42',
      '--var',
      'DEPLOYED_COMMIT:0123456789abcdef0123',
    ]);
    expect(versionLabels({})).toEqual([]);
  });

  test('lists public base URLs by Worker name', () => {
    expect(
      publicBaseUrls([
        worker('b', { healthUrl: 'https://b.example/health' }),
        worker('cron'),
        worker('a', { healthUrl: 'https://a.example/health' }),
      ]),
    ).toEqual({ a: 'https://a.example', b: 'https://b.example' });
  });
});

describe('checkHealth', () => {
  const sleep = () => Promise.resolve();

  test('retries until the Worker answers ok', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(new Response('nope', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ status: 'ok' }));
    await expect(checkHealth('https://x/health', { fetch, sleep })).resolves.toEqual({
      ok: true,
      detail: 'healthy after 3 attempt(s)',
    });
  });

  test('fails after the last attempt with the last reason', async () => {
    const fetch = vi.fn(async () => new Response('down', { status: 500 }));
    const result = await checkHealth('https://x/health', { fetch, sleep, attempts: 2 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ ok: false, detail: 'unhealthy after 2 attempts: HTTP 500 down' });
  });
});

describe('deployWorkers', () => {
  const env = { SENTRY_DSN: 'dsn' };
  const healthy = async () => ({ ok: true, detail: 'healthy' });

  function recorder(failing = []) {
    const calls = [];
    const wrangler = (name, args, input) => {
      calls.push([name, args.join(' '), input]);
      return !failing.some(([worker, command]) => worker === name && args.join(' ') === command);
    };
    return { calls, wrangler };
  }

  test('syncs secrets, then deploys tagged, then checks health', async () => {
    const { calls, wrangler } = recorder();
    const health = vi.fn(healthy);
    const results = await deployWorkers({
      workers: [
        worker('api', { secrets: { SENTRY_DSN: 'SENTRY_DSN' }, healthUrl: 'https://api/health' }),
      ],
      wrangler,
      health,
      env,
      sha: 'abcdef1234567890',
      log: () => {},
    });
    expect(calls).toEqual([
      ['api', 'secret bulk', '{"SENTRY_DSN":"dsn"}'],
      [
        'api',
        'deploy --tag abcdef123456 --message abcdef1234567890 Deploy --var DEPLOYED_COMMIT:abcdef1234567890',
        undefined,
      ],
    ]);
    expect(health).toHaveBeenCalledWith('https://api/health');
    expect(results).toEqual([
      { name: 'api', status: 'deployed', detail: 'https://api/health healthy' },
    ]);
  });

  test('after a rollback deploys the code before syncing secrets', async () => {
    const { calls, wrangler } = recorder();
    await deployWorkers({
      workers: [worker('api', { secrets: { SENTRY_DSN: 'SENTRY_DSN' } })],
      wrangler,
      health: healthy,
      env,
      afterRollback: true,
      log: () => {},
    });
    expect(calls.map(([, command]) => command)).toEqual(['deploy', 'secret bulk', 'deploy']);
  });

  test('carries on past a failure, skips Workers bound to it, and fails unhealthy ones', async () => {
    const { calls, wrangler } = recorder([['emails', 'deploy']]);
    const results = await deployWorkers({
      workers: [
        worker('emails'),
        worker('labels', { healthUrl: 'https://labels/health' }),
        worker('mcp', { tier: 2, entrypointDependencies: ['emails', 'labels'] }),
        worker('cron', { tier: 3 }),
      ],
      wrangler,
      health: async () => ({ ok: false, detail: 'unhealthy after 5 attempts: HTTP 500' }),
      env,
      log: () => {},
    });
    expect(results.map(({ name, status }) => [name, status])).toEqual([
      ['emails', 'failed'],
      ['labels', 'failed'],
      ['mcp', 'skipped'],
      ['cron', 'deployed'],
    ]);
    expect(results[1].detail).toBe(
      'deployed, but https://labels/health unhealthy after 5 attempts: HTTP 500',
    );
    expect(results[2].detail).toBe('binds emails, labels, which did not deploy in this run');
    expect(calls.map(([name]) => name)).toEqual(['emails', 'labels', 'cron']);
    expect(formatSummary(results)).toContain('| mcp | skipped |');
  });

  test('fails a Worker whose GitHub secret is empty without running Wrangler for it', async () => {
    const { calls, wrangler } = recorder();
    const [result] = await deployWorkers({
      workers: [worker('ai', { secrets: { OPENAI_API_KEY: 'OPENAI_API_KEY' } })],
      wrangler,
      health: healthy,
      env,
      log: () => {},
    });
    expect(result.status).toBe('failed');
    expect(calls).toEqual([]);
  });

  test('dry runs only build each Worker', async () => {
    const { calls, wrangler } = recorder();
    await deployWorkers({
      workers: [worker('ai', { secrets: { OPENAI_API_KEY: 'OPENAI_API_KEY' } })],
      wrangler,
      health: healthy,
      env: {},
      dryRun: true,
      log: () => {},
    });
    expect(calls).toEqual([['ai', 'deploy --dry-run', undefined]]);
  });
});
