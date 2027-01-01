#!/usr/bin/env node

// Production deploys, driven by workers/manifest.json. The Deploy workflow
// runs `node scripts/deploy.mjs <worker|all>`; for each selected Worker, in
// tier order, it:
//   1. after a Cloudflare rollback (--after-rollback, one Worker only),
//      deploys the code first, since Cloudflare refuses secret changes while
//      the newest version is not the live one;
//   2. synchronizes the Worker's secrets from GitHub (`wrangler secret bulk`);
//   3. deploys, tagging the version with the commit (--tag/--message) so a
//      rollback has a known target;
//   4. checks its public /health, when it has one.
// `all` carries on past a failure and fails the run at the end if any Worker
// failed. A Worker that binds an entrypoint of a Worker that failed in this
// run is skipped, so it never ships ahead of code it calls.
//
//   node scripts/deploy.mjs <worker|all> [--after-rollback] [--dry-run]
//   node scripts/deploy.mjs urls [--write]

import { readFile, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parse } from 'jsonc-parser';
import { discoverWorkers } from './workers.mjs';

const REPOSITORY_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const USAGE = `Usage:
  node scripts/deploy.mjs <worker|all> [--after-rollback] [--dry-run]
  node scripts/deploy.mjs urls [--write]`;

/**
 * @typedef {{
 *   name: string,
 *   tier: number,
 *   healthUrl: string | null,
 *   secrets: Record<string, string>,
 *   unsyncedSecrets?: Record<string, string>,
 *   entrypointDependencies: string[],
 * }} ManifestWorker
 */

/**
 * Reads workers/manifest.json and checks it against the Worker directories,
 * so a Worker cannot be added or renamed without its deploy entry.
 *
 * @param {string} [repositoryRoot]
 * @returns {Promise<ManifestWorker[]>} in deploy order
 */
export async function loadManifest(repositoryRoot = REPOSITORY_ROOT) {
  const manifest = JSON.parse(
    await readFile(path.join(repositoryRoot, 'workers', 'manifest.json'), 'utf8'),
  );
  const discovered = await discoverWorkers(repositoryRoot);
  const directories = new Set(discovered.map(({ id }) => id));
  const listed = new Set();
  /** @type {ManifestWorker[]} */
  const workers = [];
  for (const entry of manifest.workers) {
    if (listed.has(entry.name)) throw new Error(`Worker "${entry.name}" is listed twice`);
    listed.add(entry.name);
    if (!directories.has(entry.name)) {
      throw new Error(`Manifest lists "${entry.name}", which has no workers/${entry.name}/`);
    }
    if (!Number.isInteger(entry.tier) || entry.tier < 1) {
      throw new Error(`Worker "${entry.name}" needs a positive integer tier`);
    }
    if (entry.healthUrl !== null && !/^https:\/\/[^/]+\/health$/u.test(entry.healthUrl)) {
      throw new Error(`Worker "${entry.name}" healthUrl must be https://<host>/health or null`);
    }
    const config = parse(
      await readFile(path.join(repositoryRoot, 'workers', entry.name, 'wrangler.jsonc'), 'utf8'),
    );
    workers.push({
      name: entry.name,
      tier: entry.tier,
      healthUrl: entry.healthUrl,
      secrets: entry.secrets ?? {},
      unsyncedSecrets: entry.unsyncedSecrets ?? {},
      entrypointDependencies: (config.services ?? [])
        .filter((binding) => binding.entrypoint)
        .map((binding) => binding.service),
    });
  }
  const missing = [...directories].filter((name) => !listed.has(name));
  if (missing.length > 0) {
    throw new Error(`workers/manifest.json is missing: ${missing.join(', ')}`);
  }
  // Stable: Workers in one tier keep their manifest order.
  return workers
    .map((worker, index) => ({ worker, index }))
    .sort((left, right) => left.worker.tier - right.worker.tier || left.index - right.index)
    .map(({ worker }) => worker);
}

/**
 * @param {ManifestWorker[]} workers
 * @param {string} target a Worker name or `all`
 */
export function selectWorkers(workers, target) {
  if (target === 'all') return workers;
  const worker = workers.find(({ name }) => name === target);
  if (!worker) {
    throw new Error(
      `Unknown worker "${target}". Available workers: ${workers.map(({ name }) => name).join(', ')}`,
    );
  }
  return [worker];
}

/**
 * The public base URL of every Worker that has one (the custom domain its
 * /health answers on): the file Cookie-Web's src/lib/apiWorkers.js can be
 * checked against.
 *
 * @param {ManifestWorker[]} workers
 */
export function publicBaseUrls(workers) {
  return Object.fromEntries(
    workers
      .filter(({ healthUrl }) => healthUrl)
      .map(({ name, healthUrl }) => [name, new URL(/** @type {string} */ (healthUrl)).origin])
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

/**
 * Every GitHub secret a manifest entry reads. deploy.yml must pass each one.
 *
 * @param {ManifestWorker[]} workers
 */
export function githubSecretNames(workers) {
  return [...new Set(workers.flatMap(({ secrets }) => Object.values(secrets)))].sort();
}

/**
 * The `wrangler secret bulk` payload for one Worker. Like wrangler-action
 * before it, a listed secret with no value fails that Worker's deploy rather
 * than uploading an empty secret.
 *
 * @param {ManifestWorker} worker
 * @param {Record<string, string | undefined>} env
 */
export function secretPayload(worker, env) {
  const payload = {};
  const missing = [];
  for (const [secret, githubSecret] of Object.entries(worker.secrets)) {
    const value = env[githubSecret];
    if (!value) missing.push(githubSecret === secret ? secret : `${secret} (${githubSecret})`);
    else payload[secret] = value;
  }
  if (missing.length > 0) {
    throw new Error(`No value for GitHub secret(s): ${missing.join(', ')}`);
  }
  return payload;
}

/**
 * Tag and message for the Worker version, so `wrangler versions list` shows
 * which commit each version is, and the commit as a var, which /health reports
 * (shared/health.js).
 *
 * @param {{ sha?: string, runId?: string, note?: string }} options
 */
export function versionLabels({ sha, runId, note }) {
  if (!sha) return [];
  const message = [sha, runId ? `Deploy run ${runId}` : 'Deploy', note].filter(Boolean).join(' ');
  return ['--tag', sha.slice(0, 12), '--message', message, '--var', `DEPLOYED_COMMIT:${sha}`];
}

/**
 * GET the Worker's /health until it answers 200 {"status":"ok"}.
 *
 * @param {string} url
 * @param {{ fetch?: typeof fetch, attempts?: number, timeoutMs?: number, delayMs?: number, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
export async function checkHealth(url, options = {}) {
  const {
    fetch: request = fetch,
    attempts = 5,
    timeoutMs = 5000,
    delayMs = 3000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;
  let detail = '';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await request(url, {
        headers: { 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await response.text();
      let status;
      try {
        status = JSON.parse(body)?.status;
      } catch {
        status = undefined;
      }
      if (response.status === 200 && status === 'ok') {
        return { ok: true, detail: `healthy after ${attempt} attempt(s)` };
      }
      detail = `HTTP ${response.status} ${body.slice(0, 120)}`;
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    if (attempt < attempts) await sleep(delayMs);
  }
  return { ok: false, detail: `unhealthy after ${attempts} attempts: ${detail}` };
}

/**
 * Deploys each Worker in order, carrying on past failures.
 *
 * @param {{
 *   workers: ManifestWorker[],
 *   wrangler: (worker: string, args: string[], input?: string) => boolean,
 *   health: (url: string) => Promise<{ ok: boolean, detail: string }>,
 *   env: Record<string, string | undefined>,
 *   afterRollback?: boolean,
 *   dryRun?: boolean,
 *   sha?: string,
 *   runId?: string,
 *   log?: (line: string) => void,
 * }} options
 * @returns {Promise<{ name: string, status: 'deployed' | 'failed' | 'skipped', detail: string }[]>}
 */
export async function deployWorkers({
  workers,
  wrangler,
  health,
  env,
  afterRollback = false,
  dryRun = false,
  sha,
  runId,
  log = console.log,
}) {
  const results = [];
  const notDeployed = new Set();
  for (const worker of workers) {
    const blockedBy = worker.entrypointDependencies.filter((name) => notDeployed.has(name));
    if (blockedBy.length > 0) {
      notDeployed.add(worker.name);
      results.push({
        name: worker.name,
        status: /** @type {const} */ ('skipped'),
        detail: `binds ${blockedBy.join(', ')}, which did not deploy in this run`,
      });
      continue;
    }
    log(`::group::${worker.name}`);
    const result = await deployOne(worker, {
      wrangler,
      health,
      env,
      afterRollback,
      dryRun,
      sha,
      runId,
    });
    log('::endgroup::');
    if (result.status !== 'deployed') notDeployed.add(worker.name);
    results.push({ name: worker.name, ...result });
  }
  return results;
}

/** @returns {Promise<{ status: 'deployed' | 'failed', detail: string }>} */
async function deployOne(worker, { wrangler, health, env, afterRollback, dryRun, sha, runId }) {
  const failed = (detail) => ({ status: /** @type {const} */ ('failed'), detail });
  if (dryRun) {
    const ok = wrangler(worker.name, ['deploy', '--dry-run', ...versionLabels({ sha, runId })]);
    return ok
      ? { status: 'deployed', detail: 'dry run passed' }
      : failed('wrangler deploy --dry-run failed');
  }
  let payload;
  try {
    payload = secretPayload(worker, env);
  } catch (error) {
    return failed(/** @type {Error} */ (error).message);
  }
  if (afterRollback) {
    const labels = versionLabels({ sha, runId, note: '(after rollback, before secrets)' });
    if (!wrangler(worker.name, ['deploy', ...labels])) {
      return failed('deploy after rollback failed');
    }
  }
  if (Object.keys(payload).length > 0) {
    if (!wrangler(worker.name, ['secret', 'bulk'], JSON.stringify(payload))) {
      return failed('secret sync failed (after a Cloudflare rollback, re-run with after_rollback)');
    }
  }
  if (!wrangler(worker.name, ['deploy', ...versionLabels({ sha, runId })])) {
    return failed('wrangler deploy failed');
  }
  if (!worker.healthUrl) return { status: 'deployed', detail: 'no public /health' };
  const check = await health(worker.healthUrl);
  return check.ok
    ? { status: 'deployed', detail: `${worker.healthUrl} ${check.detail}` }
    : failed(`deployed, but ${worker.healthUrl} ${check.detail}`);
}

/** @param {{ name: string, status: string, detail: string }[]} results */
export function formatSummary(results) {
  const icon = { deployed: 'ok', failed: 'FAILED', skipped: 'skipped' };
  return [
    '| Worker | Result | Detail |',
    '| --- | --- | --- |',
    ...results.map(
      ({ name, status, detail }) =>
        `| ${name} | ${icon[status] ?? status} | ${detail.replaceAll('|', '\\|')} |`,
    ),
  ].join('\n');
}

/** @param {Record<string, string | undefined>} env */
function wranglerRunner(env, secretNames) {
  const executable = path.join(REPOSITORY_ROOT, 'node_modules', '.bin', 'wrangler');
  // Wrangler needs only the Cloudflare credentials; the GitHub secret values
  // reach it through `secret bulk` stdin alone.
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => !secretNames.includes(key)),
  );
  return (worker, args, input) => {
    console.log(`[${worker}] wrangler ${args.join(' ')}`);
    const result = spawnSync(executable, args, {
      cwd: path.join(REPOSITORY_ROOT, 'workers', worker),
      env: childEnv,
      input,
      stdio: [input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'],
    });
    if (result.error) console.error(result.error.message);
    return result.status === 0;
  };
}

async function main() {
  const [target, ...flags] = process.argv.slice(2);
  if (!target) throw new Error('A worker name or all is required');
  const unknown = flags.filter(
    (flag) => !['--after-rollback', '--dry-run', '--write'].includes(flag),
  );
  if (unknown.length > 0) throw new Error(`Unknown option(s): ${unknown.join(', ')}`);
  const workers = await loadManifest();

  if (target === 'urls') {
    const json = `${JSON.stringify(publicBaseUrls(workers), null, 2)}\n`;
    if (flags.includes('--write')) {
      await writeFile(path.join(REPOSITORY_ROOT, 'workers', 'workers.json'), json);
    } else process.stdout.write(json);
    return;
  }

  const selected = selectWorkers(workers, target);
  let afterRollback = flags.includes('--after-rollback');
  if (afterRollback && target === 'all') {
    // As before the manifest: after_rollback applies to one Worker at a time.
    console.log('::warning::after_rollback applies only to a single Worker; ignored for all.');
    afterRollback = false;
  }
  const results = await deployWorkers({
    workers: selected,
    wrangler: wranglerRunner(process.env, githubSecretNames(workers)),
    health: (url) => checkHealth(url),
    env: process.env,
    afterRollback,
    dryRun: flags.includes('--dry-run'),
    sha: process.env.GITHUB_SHA,
    runId: process.env.GITHUB_RUN_ID,
  });

  const summary = formatSummary(results);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Deploy ${target}\n\n${summary}\n`);
  }
  const notDeployed = results.filter(({ status }) => status !== 'deployed');
  for (const { name, status, detail } of notDeployed) {
    console.log(`::error title=${name} ${status}::${detail}`);
  }
  if (notDeployed.length > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 1;
  });
}
