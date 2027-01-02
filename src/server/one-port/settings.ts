// `foliwake server`: every setting from the environment (docs: website/guide/docker-installation.md).
// Nothing here reads a file; first-start.ts adds the generated secrets of the data folder.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { SLICE_SIZE_WORD } from '@foliwake/origin/asset-urls';
import type { SliceSize } from '@foliwake/origin/server';
import { type Env, setting } from '@foliwake/release-formats/brand';

export interface ServerSettings {
  /** Everything the server keeps: configuration, accounts, secrets, storage, sites, state. */
  dataDir: string;
  /** The one public listener. */
  listenHost: string;
  port: number;
  /** Where browsers and the CLI reach the dashboard and API (no path). */
  publicOrigin: string;
  /** Managed site addresses: `<site>.live.<domain>` and `<site>.preview.<domain>`. */
  liveDomain: string;
  previewDomain: string;
  /**
   * Website history of signed-in admins: `r-<release>--<site>.<historyDomain>`. FOLIWAKE_HISTORY_DOMAIN
   * (`historyDomainSet`) wins over `addresses.historyDomain` of the configuration; this default does not.
   */
  historyDomain: string;
  historyDomainSet: boolean;
  /** The Drupal editor integration's host (FOLIWAKE_REVIEW_HOST, default `review.<domain>`; ./integration.ts). */
  reviewHost: string;
  scheme: 'http' | 'https';
  /** Required at the first start only (first-start.ts). */
  ownerEmail: string | null;
  trustProxy: boolean;
  /** FOLIWAKE_SLICES: the live sites also offer large indexed files in slices that caches keep; null: off. */
  slices: SliceSize | null;
  /** FOLIWAKE_READERS: the module that says who reads closed blocks (readers.ts); null: nobody does. */
  readersFile: string | null;
  /** FOLIWAKE_READER_KEYS as it is written: the public keys of apps that send grants (reader-keys.ts); null: none. */
  readerKeys: string | null;
  /** The storage of sites created on this server (the provisioning template of #118). */
  storage: StorageTemplate;
  /**
   * Whether a FOLIWAKE_STORAGE_* setting (endpoint, bucket, region, create-buckets) is set: then `storage`
   * replaces `provisioning.storage` of an existing configuration; otherwise the file's stays (first-start.ts).
   */
  storageSet: boolean;
}

/** A bucket per site: `{org}` and `{site}` are replaced; a `file:` endpoint is a folder of the filesystem store. */
export interface StorageTemplate {
  endpoint: string;
  bucket: string;
  region?: string;
  /** Variable names (never values) of the S3 key; absent for a local folder. */
  accessKeyEnv?: string;
  secretKeyEnv?: string;
  createBucket: boolean;
}

export class SettingsError extends Error {}

/** A setting; an empty value (as Compose passes an unset variable) counts as unset. */
const get = (name: string, env: Env): string | undefined => setting(name, env) || undefined;

/** The settings that make up the storage of new sites (the key variables are named, not copied). */
const STORAGE_SETTINGS = ['STORAGE_ENDPOINT', 'STORAGE_BUCKET', 'STORAGE_REGION', 'STORAGE_CREATE_BUCKETS'];

const DOMAIN = /^(?=.{1,200}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

function portOf(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new SettingsError(`FOLIWAKE_PORT must be a port number; got ${JSON.stringify(value)}.`);
  return port;
}

function originOf(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SettingsError(
      `FOLIWAKE_PUBLIC_ORIGIN must be an origin such as https://foliwake.example.com; got ${JSON.stringify(value)}.`,
    );
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new SettingsError(
      `FOLIWAKE_PUBLIC_ORIGIN must be an http(s) origin without a path; got ${JSON.stringify(value)}.`,
    );
  }
  return url;
}

/** The installation's storage on its own disk: `<data folder>/storage`, as a `file:` endpoint. */
export function localStorageEndpoint(dataDir: string): string {
  return pathToFileURL(path.join(dataDir, 'storage')).href;
}

function storageOf(env: Env, dataDir: string): StorageTemplate {
  const endpoint = get('STORAGE_ENDPOINT', env) || localStorageEndpoint(dataDir);
  const bucket = get('STORAGE_BUCKET', env) || 'foliwake-{org}-{site}';
  const createBucket = (get('STORAGE_CREATE_BUCKETS', env) ?? '1') !== '0';
  if (/^file:/i.test(endpoint)) return { endpoint, bucket, createBucket: true };
  if (!/^https?:\/\//i.test(endpoint))
    throw new SettingsError(
      `FOLIWAKE_STORAGE_ENDPOINT must be an http(s) S3 endpoint or a file:/// folder; got ${JSON.stringify(endpoint)}.`,
    );
  for (const name of ['STORAGE_ACCESS_KEY_ID', 'STORAGE_SECRET_ACCESS_KEY']) {
    if (!setting(name, env))
      throw new SettingsError(`FOLIWAKE_${name} is required with an S3 FOLIWAKE_STORAGE_ENDPOINT.`);
  }
  const region = get('STORAGE_REGION', env);
  return {
    endpoint,
    bucket,
    ...(region ? { region } : {}),
    accessKeyEnv: 'FOLIWAKE_STORAGE_ACCESS_KEY_ID',
    secretKeyEnv: 'FOLIWAKE_STORAGE_SECRET_ACCESS_KEY',
    createBucket,
  };
}

const under = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/** FOLIWAKE_HISTORY_DOMAIN, else `history.<domain>`: a domain of its own, apart from live and preview. */
function historyDomainOf(env: Env, domain: string, adminHost: string): string {
  const history = (get('HISTORY_DOMAIN', env) ?? `history.${domain}`).toLowerCase();
  if (!DOMAIN.test(history)) {
    const got = JSON.stringify(history);
    throw new SettingsError(`FOLIWAKE_HISTORY_DOMAIN must be a host name such as history.example.com; got ${got}.`);
  }
  for (const other of [`live.${domain}`, `preview.${domain}`]) {
    if (under(history, other) || under(other, history)) {
      throw new SettingsError(`FOLIWAKE_HISTORY_DOMAIN (${history}) must not be ${other} or overlap it.`);
    }
  }
  if (under(adminHost, history)) {
    throw new SettingsError(`FOLIWAKE_HISTORY_DOMAIN (${history}) must not contain the dashboard's host ${adminHost}.`);
  }
  return history;
}

/** FOLIWAKE_REVIEW_HOST, else `review.<domain>`: one host, apart from the dashboard and the site domains. */
function reviewHostOf(env: Env, domain: string, taken: { adminHost: string; domains: string[] }): string {
  const host = (get('REVIEW_HOST', env) ?? `review.${domain}`).toLowerCase();
  if (!DOMAIN.test(host)) {
    const got = JSON.stringify(host);
    throw new SettingsError(`FOLIWAKE_REVIEW_HOST must be a host name such as review.example.com; got ${got}.`);
  }
  if (host === taken.adminHost) {
    throw new SettingsError(`FOLIWAKE_REVIEW_HOST (${host}) must differ from the dashboard's host.`);
  }
  for (const other of taken.domains) {
    if (under(host, other)) throw new SettingsError(`FOLIWAKE_REVIEW_HOST (${host}) must not be under ${other}.`);
  }
  return host;
}

/**
 * FOLIWAKE_SLICES. A Varnish whose configuration this server writes must have a storage for slices alone: in the one
 * storage of the pages they would push pages out.
 */
function slicesOf(env: Env): SliceSize | null {
  const value = get('SLICES', env);
  if (value === undefined) return null;
  if (value !== SLICE_SIZE_WORD) {
    const got = JSON.stringify(value);
    throw new SettingsError(`FOLIWAKE_SLICES must be ${SLICE_SIZE_WORD}, or unset to turn slices off; got ${got}.`);
  }
  const isInPageStorage = get('CACHE_VCL_OUTPUT', env) !== undefined && get('CACHE_SLICE_STORAGE', env) === undefined;
  if (isInPageStorage) {
    throw new SettingsError(
      'FOLIWAKE_SLICES with FOLIWAKE_CACHE_VCL_OUTPUT needs FOLIWAKE_CACHE_SLICE_STORAGE: ' +
        'the Varnish of this server would keep slices in the same storage as pages. ' +
        'Name a storage for slices, or unset FOLIWAKE_SLICES.',
    );
  }
  return value;
}

function readersFileOf(env: Env): string | null {
  const file = get('READERS', env);
  if (file === undefined) return null;
  if (path.isAbsolute(file)) return file;
  throw new SettingsError(`FOLIWAKE_READERS must be the absolute path of a module; got ${JSON.stringify(file)}.`);
}

/** The browsers' port of the public origin (its scheme's default when it names none). */
export function publicPortOf(publicOrigin: string): number {
  const url = new URL(publicOrigin);
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

/** The server's settings; `dataDir` from --data, else FOLIWAKE_DATA_DIR, else /data. */
export function serverSettings(
  env: Env = process.env,
  overrides: { dataDir?: string; port?: number } = {},
): ServerSettings {
  const dataDir = path.resolve(overrides.dataDir ?? get('DATA_DIR', env) ?? '/data');
  const port = overrides.port ?? portOf(get('PORT', env), 8080);
  const origin = originOf(get('PUBLIC_ORIGIN', env) ?? `http://localhost:${port}`);
  const domain = (get('DOMAIN', env) ?? origin.hostname).toLowerCase();
  if (!DOMAIN.test(domain)) {
    throw new SettingsError(
      'FOLIWAKE_DOMAIN must be a host name such as example.com (sites get <site>.live.<domain>); ' +
        `got ${JSON.stringify(domain)}.`,
    );
  }
  const ownerEmail = get('OWNER_EMAIL', env) ?? null;
  if (ownerEmail !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail))
    throw new SettingsError(`FOLIWAKE_OWNER_EMAIL must be an e-mail address; got ${JSON.stringify(ownerEmail)}.`);
  const historyDomain = historyDomainOf(env, domain, origin.hostname);
  const siteDomains = [`live.${domain}`, `preview.${domain}`, historyDomain];
  return {
    dataDir,
    listenHost: get('LISTEN_HOST', env) ?? '127.0.0.1',
    port,
    publicOrigin: origin.origin,
    liveDomain: `live.${domain}`,
    previewDomain: `preview.${domain}`,
    historyDomain,
    historyDomainSet: get('HISTORY_DOMAIN', env) !== undefined,
    reviewHost: reviewHostOf(env, domain, { adminHost: origin.hostname, domains: siteDomains }),
    scheme: origin.protocol === 'https:' ? 'https' : 'http',
    ownerEmail,
    trustProxy: get('TRUST_PROXY', env) === '1',
    slices: slicesOf(env),
    readersFile: readersFileOf(env),
    readerKeys: get('READER_KEYS', env) ?? null,
    storage: storageOf(env, dataDir),
    storageSet: STORAGE_SETTINGS.some((name) => get(name, env) !== undefined),
  };
}
