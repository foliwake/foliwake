// The server's template for sites made by `sites.create`:
// `provisioning` at the top of foliwake.config.json. No secrets, only variable
// names. Absent: this server does not create sites.
import path from 'node:path';

import { isFileEndpoint } from './storage-config.js';

export interface Provisioning {
  /** Code checkouts: `<sitesDir>/<site>/frontend` (relative to the file in the file). */
  sitesDir: string;
  /** State folders: `<stateDir>/<site>`. */
  stateDir: string;
  storage: {
    endpoint: string;
    region: string;
    /** With `{site}` and optionally `{org}`. */
    bucket: string;
    /** Variable names of the S3 key; null for a local folder (`file:///…`, src/sites/storage-config.ts). */
    accessKeyEnv: string | null;
    secretKeyEnv: string | null;
    /** Create the bucket when it does not exist (the key must be allowed to); else it must exist. */
    createBucket: boolean;
  };
  /** With `{SITE}`: each site's own `<SITE>__…` name (`{SITE}__PREVIEW_TOKEN`), so no two sites share a token. */
  previewTokenEnv: string | null;
}

/** `{SITE}` in a variable-name pattern: the site id as a credential namespace body (src/core/sites/tenant-rules.ts). */
const siteNameOf = (pattern: string, site: string): string => pattern.replaceAll('{SITE}', site.toUpperCase().replaceAll('-', '_'));

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** The problems of a `provisioning` block (empty: valid). */
export function provisioningProblems(raw: unknown, managedAddresses: boolean): string[] {
  if (raw === undefined) return [];
  if (!isObject(raw)) return ['"provisioning" must be an object'];
  const problems: string[] = managedAddresses ? [] : ['"provisioning" needs installation "addresses": sites made by sites.create use managed addresses'];
  for (const key of Object.keys(raw)) if (!['sitesDir', 'stateDir', 'storage', 'previewTokenEnv'].includes(key)) problems.push(`unknown key "provisioning.${key}"`);
  for (const key of ['sitesDir', 'stateDir'] as const) if (!isText(raw[key])) problems.push(`provisioning.${key} must be a folder path`);
  if (raw.previewTokenEnv !== undefined && !(typeof raw.previewTokenEnv === 'string' && ENV_NAME.test(siteNameOf(raw.previewTokenEnv, 'site')))) problems.push('provisioning.previewTokenEnv must be an environment variable name, optionally with {SITE} (e.g. {SITE}__PREVIEW_TOKEN)');
  const storage = raw.storage;
  if (!isObject(storage)) return [...problems, 'provisioning.storage must be an object'];
  for (const key of Object.keys(storage)) if (!['endpoint', 'region', 'bucket', 'accessKeyEnv', 'secretKeyEnv', 'createBucket'].includes(key)) problems.push(`unknown key "provisioning.storage.${key}"`);
  if (!isText(storage.endpoint)) problems.push('provisioning.storage.endpoint must be a URL');
  else {
    try {
      const url = new URL(storage.endpoint);
      if (url.protocol === 'file:') {
        if (url.host || url.pathname === '/' || url.search || url.hash) problems.push('provisioning.storage.endpoint: a local folder must be an absolute folder URL such as file:///data/storage');
      } else if (url.protocol !== 'https:' && url.protocol !== 'http:') problems.push('provisioning.storage.endpoint must be an http(s) URL or a local folder (file:///…)');
    } catch {
      problems.push('provisioning.storage.endpoint must be a URL');
    }
  }
  const local = isText(storage.endpoint) && isFileEndpoint(storage.endpoint);
  if (storage.region !== undefined && !isText(storage.region)) problems.push('provisioning.storage.region must be text');
  if (!isText(storage.bucket) || !storage.bucket.includes('{site}') || !/^[a-z0-9.{}-]+$/.test(storage.bucket)) problems.push('provisioning.storage.bucket must be a bucket name pattern with {site} (and optionally {org}), e.g. foliwake-{org}-{site}');
  for (const key of ['accessKeyEnv', 'secretKeyEnv'] as const) {
    if (local) {
      if (storage[key] !== undefined) problems.push(`provisioning.storage.${key}: a local folder (file:) needs no key`);
    } else if (!(typeof storage[key] === 'string' && ENV_NAME.test(storage[key]))) problems.push(`provisioning.storage.${key} must be an environment variable name`);
  }
  if (storage.createBucket !== undefined && typeof storage.createBucket !== 'boolean') problems.push('provisioning.storage.createBucket must be true or false');
  return problems;
}

/** The block, once provisioningProblems() found none; null when absent. Paths stay as written. */
export function parseProvisioning(raw: unknown): Provisioning | null {
  if (!isObject(raw)) return null;
  const storage = raw.storage as Record<string, unknown>;
  return {
    sitesDir: String(raw.sitesDir),
    stateDir: String(raw.stateDir),
    storage: {
      endpoint: String(storage.endpoint),
      region: typeof storage.region === 'string' ? storage.region : 'us-east-1',
      bucket: String(storage.bucket),
      accessKeyEnv: typeof storage.accessKeyEnv === 'string' ? storage.accessKeyEnv : null,
      secretKeyEnv: typeof storage.secretKeyEnv === 'string' ? storage.secretKeyEnv : null,
      createBucket: storage.createBucket === true,
    },
    previewTokenEnv: typeof raw.previewTokenEnv === 'string' ? raw.previewTokenEnv : null,
  };
}

export const SITE_SOURCE_ID = 'content';

/** The entry `sites.create` adds to the file: paths relative to the file, as an operator would write them. */
export function siteEntryOf(provisioning: Provisioning, { site, org, repository }: { site: string; org: string; repository: string | null }): Record<string, unknown> {
  const frontend = path.posix.join(provisioning.sitesDir.split(path.sep).join('/'), site, 'frontend');
  const stateDir = path.posix.join(provisioning.stateDir.split(path.sep).join('/'), site);
  return {
    id: site,
    org,
    code: { root: frontend, repository },
    // The project's pages arrive as pushes from its folder (`foliwake preview`, slice b), kept beside its state.
    sources: [{ id: SITE_SOURCE_ID, displayName: 'Project pages', plugin: 'cli-push', owns: ['/'], settings: { root: path.posix.join(stateDir, 'pushed', SITE_SOURCE_ID, 'current') } }],
    storage: {
      endpoint: provisioning.storage.endpoint,
      bucket: provisioning.storage.bucket.replaceAll('{site}', site).replaceAll('{org}', org),
      region: provisioning.storage.region,
      ...(provisioning.storage.accessKeyEnv && provisioning.storage.secretKeyEnv ? { accessKeyEnv: provisioning.storage.accessKeyEnv, secretKeyEnv: provisioning.storage.secretKeyEnv } : {}),
    },
    stateDir,
    ...(provisioning.previewTokenEnv ? { previewTokenEnv: siteNameOf(provisioning.previewTokenEnv, site) } : {}),
  };
}

/** What `sites.create` refuses or fails with; core answers each code with its own fixed text (src/core/errors.ts). */
export type ProvisioningErrorCode =
  | 'SITES_CREATE_UNAVAILABLE'
  | 'SITE_EXISTS'
  | 'SITE_STATE_EXISTS'
  | 'SITE_CONFIG_REFUSED'
  | 'SITE_CONFIG_CONFLICT'
  | 'STORAGE_BUCKET_MISSING'
  | 'STORAGE_BUCKET_OCCUPIED'
  | 'CODE_BUNDLE_INVALID'
  | 'CODE_BUNDLE_REFUSED'
  | 'SITE_CREATION_BUSY'
  | 'SITE_ORG_UNKNOWN';

export class ProvisioningError extends Error {
  declare readonly code: ProvisioningErrorCode;

  /** `detail` may name paths and the bucket: it goes to the server's log, never into an answer. */
  constructor(code: ProvisioningErrorCode, detail: string) {
    super(detail);
    this.name = 'ProvisioningError';
    this.code = code;
  }
}
