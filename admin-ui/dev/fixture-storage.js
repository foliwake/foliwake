// @ts-check
// Fixture answers of core's storage procedures (`sites.storageSummary`, `sites.checkStorage`,
// `sites.checkStorageTarget`) for UI development and the dashboard's browser tests. No bucket or disk is
// touched: the summary is read from the fixture's site entry, a check passes unless a named key variable
// is not set in the fixture's environment. Variable values never leave this module; only set / missing.

const R2_HOST = /\.r2\.cloudflarestorage\.com$/i;
const R2_ACCOUNT = /^([0-9a-f]{32})\./i;
const AWS_HOST = /(^|\.)amazonaws\.com$/i;
const AWS_REGION = /^s3[.-]([a-z0-9-]+)\.amazonaws\.com$/i;

/** The kind of a storage entry, by the engine's rule (src/shared/storage-kind.ts). @param {any} storage */
function kindOf(storage) {
  const endpoint = String(storage?.endpoint ?? '');
  if (/^file:/i.test(endpoint)) return 'local';
  if (endpoint === '') return storage?.region ? 's3' : 'other';
  let host = '';
  try {
    host = new URL(endpoint).hostname;
  } catch {
    return 'other';
  }
  if (R2_HOST.test(host)) return 'r2';
  return AWS_HOST.test(host) ? 's3' : 'other';
}

/** @param {any} storage @param {string} kind */
function regionOf(storage, kind) {
  if (storage.region) return storage.region;
  if (kind === 'r2') return 'auto';
  if (kind !== 's3') return undefined;
  try {
    return AWS_REGION.exec(new URL(storage.endpoint).hostname)?.[1];
  } catch {
    return undefined;
  }
}

/** @param {any} storage @param {Record<string, string>} env */
function keysOf(storage, env) {
  const state = (/** @type {string | undefined} */ name) => (name && env[name] ? 'set' : 'missing');
  return {
    keys: { keyId: state(storage.accessKeyEnv), secret: state(storage.secretKeyEnv) },
    ...(storage.accessKeyEnv ? { keyIdEnv: storage.accessKeyEnv } : {}),
    ...(storage.secretKeyEnv ? { secretEnv: storage.secretKeyEnv } : {}),
  };
}

/** @param {any} storage @param {string} kind */
function placeOf(storage, kind) {
  if (kind === 'local') {
    const root = decodeURIComponent(new URL(storage.endpoint).pathname).replace(/\/+$/, '');
    return { folder: `${root}/${storage.bucket}` };
  }
  const region = regionOf(storage, kind);
  const accountId = kind === 'r2' ? R2_ACCOUNT.exec(new URL(storage.endpoint).hostname)?.[1] : undefined;
  return {
    endpoint: storage.endpoint,
    bucket: storage.bucket,
    ...(region ? { region } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

const USAGE = { objects: 3912, bytes: 2_400_000_000, truncated: false };

/** The last "Check now" of each site, in memory like the rest of the fixture. */
const LAST_CHECKS = new Map();

/**
 * The owner's summary of a fixture site (the fixture account has installation authority).
 * @param {any} site @param {Record<string, string>} env
 */
export function fixtureStorageSummary(site, env) {
  const storage = site.storage ?? {};
  const kind = kindOf(storage);
  const local = kind === 'local';
  return {
    site: site.id,
    kind,
    details: 'shown',
    ...placeOf(storage, kind),
    ...(local ? { keys: null, freeBytes: 38_000_000_000 } : keysOf(storage, env)),
    usage: { ...USAGE, countedAt: new Date().toISOString() },
    lastCheck: LAST_CHECKS.get(site.id) ?? null,
    previous: null,
    canMove: true,
  };
}

const STEP_IDS = ['env', 'reach', 'list', 'empty', 'write', 'read', 'conditional', 'delete', 'space'];

/** @param {string[]} ids @param {string | null} missing */
function steps(ids, missing) {
  return ids.map((id) => {
    if (missing)
      return id === 'env' ? { id, ok: false, variable: missing, code: 'STORAGE_KEYS_MISSING' } : { id, ok: null };
    return { id, ok: true, message: 'Passed (fixture).' };
  });
}

/**
 * `sites.checkStorageTarget`: passes unless a named variable is not set.
 * @param {any} target @param {Record<string, string>} env
 */
export function fixtureCheckTarget(target, env) {
  const local = target.kind === 'local';
  const missing = local ? null : (['keyIdEnv', 'secretEnv'].find((field) => !env[target[field]]) ?? null);
  const ids = local
    ? STEP_IDS.filter((id) => !['list', 'conditional'].includes(id))
    : STEP_IDS.filter((id) => id !== 'space');
  return {
    ok: missing === null,
    kind: target.kind,
    steps: steps(ids, missing),
    checkedAt: new Date().toISOString(),
    endpoint: local ? null : (target.endpoint ?? null),
    region: local ? null : (target.region ?? 'auto'),
    ownCopy: false,
    checkedWith: local ? null : target.keyIdEnv,
  };
}

/** `sites.checkStorage` of a fixture site: passes. @param {any} site */
export function fixtureCheckStorage(site) {
  const kind = kindOf(site.storage ?? {});
  const ids = STEP_IDS.filter((id) => id !== 'empty' && id !== 'space');
  const checkedAt = new Date().toISOString();
  LAST_CHECKS.set(site.id, { at: checkedAt, read: true, write: true, by: 'manual' });
  return { ok: true, kind, steps: steps(ids, null), usage: { ...USAGE, countedAt: checkedAt }, checkedAt };
}

/**
 * The summary as core answers an organisation admin: kind, usage and last check; no place, no key names.
 * @param {any} summary
 */
export function hiddenStorageSummary(summary) {
  const { site, kind, usage, lastCheck, previous } = summary;
  const moveUnavailable = {
    code: 'INSTALLATION_REQUIRED',
    category: 'forbidden',
    retryable: false,
    message: "Only the installation's owner may move a site's storage.",
  };
  return { site, kind, details: 'hidden', keys: null, usage, lastCheck, previous, canMove: false, moveUnavailable };
}
