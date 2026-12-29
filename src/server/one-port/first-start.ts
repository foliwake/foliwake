// The first start of `foliwake server`, repeated safely on every start (idempotent):
//   - the data folder (0700) and its generated secrets: the preview secret (data-env.ts, at least 32
//     characters when set explicitly) and the sign-in secret (src/auth/secret-file.ts);
//   - the server configuration, when absent: server mode (sites in the database beside the
//     accounts) with managed addresses and the `provisioning` template of sites.create.
//     Written once; a later start changes only its `provisioning.storage`, and only when a FOLIWAKE_STORAGE_*
//     setting is set and differs (in the package the environment wins, the
//     file is the fallback when no such setting is set). The start says which fields it replaced;
//   - the owner: the first account (admin of the default organisation, installation authority),
//     FOLIWAKE_OWNER_EMAIL; a fresh one-time sign-in link at every start until the owner signed in once.
// Starts on one data folder are serialised by an OS lock (an exclusive SQLite transaction on a lock
// file: never stale, it ends with its process), and every generated file is published whole.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { AccountsError } from '../../accounts/accounts.js';
import type { ServerAuth } from '../../auth/server-auth.js';
import { MIN_SECRET_LENGTH, authSecret } from '../../auth/secret-file.js';
import { authDir } from '../../auth/server-auth.js';
import { loadProjectConfig } from '../../sites/config.js';
import { PREVIEW_SECRET_ENV } from './preview-tokens.js';
import { ensureDataEnv, loadDataEnv, publishFile } from './data-env.js';
import { FileLockBusy } from '../../shared/file-lock.js';
import { DataBackupError, RESTORE } from '../backup/data-files.js';
import { withStartLock } from '../backup/data-locks.js';
import { finishSwap, isRestoreUnfinished, isSwapDecided } from '../backup/swap.js';
import { recordServerStart } from './server-start.js';
import { SettingsError, type ServerSettings } from './settings.js';

export const CONFIG_FILE = 'foliwake.config.json';

/**
 * The configuration a new server starts with: server mode (no "sites" in the file), managed addresses,
 * and how sites.create makes a site (`provisioning`, src/sites/provisioning.ts): its code and state in
 * the data folder, a bucket (or local folder) per site from FOLIWAKE_STORAGE_*, its own preview token.
 */
export function serverConfigTemplate(settings: ServerSettings): Record<string, unknown> {
  return {
    version: 1,
    addresses: { liveDomain: settings.liveDomain, previewDomain: settings.previewDomain, scheme: settings.scheme },
    siteStore: { kind: 'sqlite' },
    provisioning: { sitesDir: 'sites', stateDir: 'state', storage: settings.storage, previewTokenEnv: '{SITE}__PREVIEW_TOKEN' },
  };
}

const STORAGE_FIELDS = ['endpoint', 'bucket', 'region', 'accessKeyEnv', 'secretKeyEnv', 'createBucket'] as const;

/** A value for the log: an endpoint without any user or password in it. */
function shown(field: string, value: unknown): string {
  if (value === undefined) return '(unset)';
  if (field === 'endpoint' && typeof value === 'string') {
    try {
      const url = new URL(value);
      url.username = '';
      url.password = '';
      return url.href;
    } catch {
      return '(not a URL)';
    }
  }
  return JSON.stringify(value);
}

/** `provisioning.storage` of the configuration file, or undefined when it is unreadable or has none. */
function storedStorage(configFile: string): unknown {
  try {
    const file = JSON.parse(readFileSync(configFile, 'utf8')) as { provisioning?: { storage?: unknown } } | null;
    return file?.provisioning?.storage;
  } catch {
    return undefined; // an unreadable file is the loader's error, with its own message
  }
}

/** The fields of `stored` that differ from `wanted`, as a log line: names, endpoints and buckets, never a secret. */
function storageDifferences(stored: unknown, wanted: Record<string, unknown>): string {
  const isRecord = stored !== null && typeof stored === 'object' && !Array.isArray(stored);
  const file = isRecord ? (stored as Record<string, unknown>) : {};
  const fields = STORAGE_FIELDS.filter((field) => !isDeepStrictEqual(file[field], wanted[field]));
  const describe = (field: string) => `${field}: ${shown(field, file[field])} -> ${shown(field, wanted[field])}`;
  return fields.map(describe).join('; ');
}

/** The configuration with `storage` as its `provisioning.storage`; the rest of the file as it is. */
function withStorage(configFile: string, storage: Record<string, unknown>): string {
  const file = JSON.parse(readFileSync(configFile, 'utf8')) as { provisioning: Record<string, unknown> };
  file.provisioning = { ...file.provisioning, storage };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/**
 * The storage of new sites when the server starts on an existing configuration: with a FOLIWAKE_STORAGE_*
 * setting set, the environment's storage replaces a different `provisioning.storage` in the file (the
 * engine must accept the result, else the file is put back and the start fails); without one, the file's
 * stays. Returns the line to log, or null when nothing changed. Existing sites keep their storage.
 */
export async function applyStorageSettings(configFile: string, settings: ServerSettings, env: NodeJS.ProcessEnv): Promise<string | null> {
  const stored = storedStorage(configFile);
  const wanted = (serverConfigTemplate(settings).provisioning as { storage: Record<string, unknown> }).storage;
  if (!settings.storageSet || stored === undefined || isDeepStrictEqual(stored, wanted)) return null;
  const differences = storageDifferences(stored, wanted);
  const before = readFileSync(configFile);
  publishFile(configFile, withStorage(configFile, wanted));
  try {
    await loadProjectConfig({ file: configFile, env });
  } catch (error) {
    publishFile(configFile, before.toString('utf8')); // a storage this engine refuses is not left behind
    throw error;
  }
  return (
    `FOLIWAKE_STORAGE_* replaced "provisioning.storage" in ${configFile} (${differences}). ` +
    'Sites created from now on use it; existing sites keep their storage.'
  );
}

/** A restore that was stopped is finished, when its data was complete; a server never starts on the half of one. */
function finishRestore(dataDir: string, configFile: string): void {
  if (!isRestoreUnfinished(dataDir)) return finishSwap(dataDir);
  if (existsSync(configFile)) return; // the data from before that restore is whole; the next restore cleans up
  throw new SettingsError(
    `A restore into ${dataDir} was stopped before its data was complete. Run the restore again; to begin with an empty ` +
      `server instead, delete ${path.join(dataDir, RESTORE)}.`,
  );
}

/** Another process holds the start lock: another start is waited for, a restore is not. */
function refuseDuringRestore(dataDir: string): void {
  if (!isRestoreUnfinished(dataDir) && !isSwapDecided(dataDir)) return;
  throw new SettingsError(`A restore into ${dataDir} runs. The server does not start before it is done.`);
}

/** What keeps a server from its data is for the operator to correct, like a wrong setting. */
async function asSettingsError<T>(work: Promise<T>, dataDir: string): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof DataBackupError) throw new SettingsError(error.message);
    if (!(error instanceof FileLockBusy)) throw error;
    throw new SettingsError(`Another start of a server, or a restore, has held ${dataDir} for a minute.`);
  }
}

/** The data folder, its secrets (loaded into `env` where unset) and, when absent, the server configuration. */
export async function prepareDataDir(settings: ServerSettings, env: NodeJS.ProcessEnv = process.env): Promise<{ configFile: string; created: boolean; warnings: string[] }> {
  mkdirSync(settings.dataDir, { recursive: true, mode: 0o700 });
  chmodSync(settings.dataDir, 0o700);
  const configFile = path.join(settings.dataDir, CONFIG_FILE);
  const { dataDir } = settings;
  const prepare = async () => {
    finishRestore(settings.dataDir, configFile);
    recordServerStart(settings.dataDir, new Date(), env);
    ensureDataEnv(settings.dataDir);
    loadDataEnv(settings.dataDir, env);
    // Stored credentials live in this data folder (src/credentials/file-backend.ts); --data names it too.
    env.FOLIWAKE_DATA_DIR ??= settings.dataDir;
    const previewSecret = env[PREVIEW_SECRET_ENV] ?? '';
    if (previewSecret.length < MIN_SECRET_LENGTH) throw new SettingsError(`${PREVIEW_SECRET_ENV} must be at least ${MIN_SECRET_LENGTH} characters long (each site's preview token is derived from it).`);
    authSecret(authDir(configFile), env); // the sign-in secret too, under the same lock
    if (existsSync(configFile)) {
      const replaced = await applyStorageSettings(configFile, settings, env);
      return { configFile, created: false, warnings: replaced ? [replaced] : [] };
    }
    publishFile(configFile, `${JSON.stringify(serverConfigTemplate(settings), null, 2)}\n`);
    try {
      await loadProjectConfig({ file: configFile, env }); // the engine runs it (server mode opens its site store)
    } catch (error) {
      rmSync(configFile, { force: true }); // a template this engine refuses is not left behind
      throw error;
    }
    return { configFile, created: true, warnings: [] };
  };
  const onWait = (): void => refuseDuringRestore(dataDir);
  return asSettingsError(withStartLock(dataDir, prepare, { onWait }), dataDir);
}

/** The owner account: made at the first start; until it has signed in once, a fresh link at every start. */
export async function ownerSignIn(auth: ServerAuth, email: string | null): Promise<{ email: string; link: string } | null> {
  const store = auth.accounts.store;
  let ownerId = store.auditLog().find((entry) => entry.action === 'account.bootstrapped')?.accountId ?? null;
  if (ownerId === null) {
    if (store.accountCount() > 0) return null; // accounts made another way: no owner to sign in here
    if (!email) throw new SettingsError('FOLIWAKE_OWNER_EMAIL is required at the first start: the e-mail address of the owner account (no mail is sent).');
    try {
      ownerId = auth.accounts.bootstrap(email, { installationAdmin: true }).id;
    } catch (error) {
      if (error instanceof AccountsError && error.code === 'ALREADY_BOOTSTRAPPED') return null;
      throw error;
    }
  }
  const signedIn = store.auditLog().some((entry) => entry.accountId === ownerId && entry.action === 'identity.linked');
  const owner = store.accountById(ownerId);
  if (signedIn || !owner || owner.disabled) return null;
  return { email: owner.email, link: await auth.adapter.issueSignInLink(owner.email, '/') };
}
