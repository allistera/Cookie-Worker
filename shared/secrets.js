/**
 * Resolves Cloudflare Secrets Store bindings (`SecretsStoreSecret`) into plain
 * strings at Worker entrypoints so downstream handlers, Sentry secret
 * scrubbing, and unit tests can continue reading string values from `env`.
 *
 * Plain string secrets and undefined bindings (local `.dev.vars`, Vitest) are
 * left untouched. Nothing is cached across invocations so secret rotations in
 * Secrets Store take effect immediately.
 */

const SHARED_SECRETS = /** @type {const} */ ([
  'OPENAI_API_KEY',
  'MEILISEARCH_API_KEY',
  'HTTP_TRIGGER_TOKEN',
  'ENRICHER_TRIGGER_TOKEN',
  'COOKIE_WEB_FLUSH_TOKEN',
  'SCHEDULED_SEND_FLUSH_TOKEN',
]);

const TRIGGERS = /** @type {const} */ (['fetch', 'scheduled', 'email', 'queue']);

/** @param {unknown} value */
function isSecretsStoreBinding(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (/** @type {{get?: unknown}} */ (value).get) === 'function'
  );
}

/**
 * Returns `env` unchanged when none of `names` are Secrets Store bindings;
 * otherwise returns a shallow copy with those bindings resolved to strings.
 *
 * @template {Record<string, any>} E
 * @param {E} env
 * @param {readonly string[]} [names]
 * @returns {Promise<E>}
 */
export async function resolveSecrets(env, names = SHARED_SECRETS) {
  if (!env || typeof env !== 'object') return env;
  /** @type {[string, {get(): Promise<string>}][]} */
  const pending = [];
  for (const name of names) {
    const value = env[name];
    if (isSecretsStoreBinding(value)) {
      pending.push([name, value]);
    }
  }
  if (pending.length === 0) return env;
  /** @type {Record<string, any>} */
  const resolved = { ...env };
  const entries = await Promise.all(
    pending.map(async ([name, binding]) => /** @type {const} */ ([name, await binding.get()])),
  );
  for (const [name, value] of entries) {
    resolved[name] = value;
  }
  return /** @type {E} */ (resolved);
}

/**
 * Wraps every runtime trigger on `worker` so Secrets Store bindings listed in
 * `names` are resolved before the handler runs.
 *
 * @template {Record<string, any>} W
 * @param {W} worker
 * @param {readonly string[]} [names]
 * @returns {W}
 */
export function withResolvedSecrets(worker, names = SHARED_SECRETS) {
  const wrapped = /** @type {Record<string, any>} */ ({ ...worker });
  for (const trigger of TRIGGERS) {
    if (typeof worker[trigger] !== 'function') continue;
    wrapped[trigger] = async (
      /** @type {any} */ subject,
      /** @type {any} */ env,
      /** @type {any} */ ctx,
    ) => {
      if (trigger === 'fetch' && subject?.method === 'OPTIONS') {
        return worker[trigger](subject, env, ctx);
      }
      return worker[trigger](subject, await resolveSecrets(env, names), ctx);
    };
  }
  return /** @type {W} */ (wrapped);
}
