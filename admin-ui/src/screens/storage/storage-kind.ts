// Where a site's releases live, read from its storage entry: this server's disk (a `file:` endpoint),
// Cloudflare R2, AWS S3 or another S3-compatible service. Only names and states are read here: a key
// variable's value never reaches the dashboard. No usage is guessed: the engine does not report it yet.
import type { CredentialRef, RawSiteStorage } from '../../api/types';

export type StorageKind = 'local' | 'r2' | 's3' | 'other';

/** The kind's name as the summary says it. */
export const KIND_NAME: Record<StorageKind, string> = {
  local: 'this server’s disk',
  r2: 'Cloudflare R2',
  s3: 'AWS S3',
  other: 'an S3-compatible service',
};

/** One key variable: its NAME and whether the server has it, never its value. */
export interface KeyVariable {
  label: 'Access key' | 'Secret key';
  name: string | null;
  status: 'set' | 'missing' | null;
}

export interface StorageSummary {
  kind: StorageKind;
  endpoint: string;
  bucket: string;
  /** The signing region; null for local disk, or when none is written or implied. */
  region: string | null;
  /** Local disk only: the folder the releases are in (`<endpoint path>/<bucket>`). */
  folder: string | null;
  /** The key variables; null for local disk, which needs no key. */
  keys: KeyVariable[] | null;
}

const R2_HOST = /\.r2\.cloudflarestorage\.com$/i;
const AWS_HOST = /(^|\.)amazonaws\.com$/i;
/** `s3.eu-west-1.amazonaws.com`, `s3-eu-west-1.amazonaws.com`, `bucket.s3.eu-west-1.amazonaws.com`. */
const AWS_REGION = /(?:^|\.)s3[.-]([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com$/i;

function hostOf(endpoint: string): string | null {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return null;
  }
}

function isFileEndpoint(endpoint: string): boolean {
  return /^file:/i.test(endpoint.trim());
}

/** The kind of storage an endpoint names; without an endpoint, a region alone means AWS S3. */
export function storageKind(storage: Pick<RawSiteStorage, 'endpoint' | 'region'>): StorageKind {
  const endpoint = storage.endpoint.trim();
  if (!endpoint) return storage.region ? 's3' : 'other';
  if (isFileEndpoint(endpoint)) return 'local';
  const host = hostOf(endpoint);
  if (host && R2_HOST.test(host)) return 'r2';
  if (host && AWS_HOST.test(host)) return 's3';
  return 'other';
}

/** The written region, or for AWS S3 the one its endpoint names. */
function regionOf(kind: StorageKind, storage: RawSiteStorage): string | null {
  if (kind === 'local') return null;
  if (storage.region) return storage.region;
  if (kind !== 's3') return null;
  return AWS_REGION.exec(hostOf(storage.endpoint) ?? '')?.[1] ?? null;
}

/** `<endpoint path>/<bucket>` of a `file:` endpoint, as the engine opens it. */
function localFolder(storage: RawSiteStorage): string {
  let path: string;
  try {
    path = decodeURIComponent(new URL(storage.endpoint).pathname);
  } catch {
    path = storage.endpoint.replace(/^file:\/*/i, '/');
  }
  return `${path.replace(/\/+$/, '')}/${storage.bucket}`;
}

function keyVariable(label: KeyVariable['label'], name: string | undefined, ref: CredentialRef | null): KeyVariable {
  if (!name) return { label, name: null, status: null };
  // The status belongs to the saved name only.
  const status = ref && ref.env === name ? ref.status : null;
  return { label, name, status };
}

export interface StorageCredentials {
  accessKey: CredentialRef | null;
  secretKey: CredentialRef | null;
}

/** What the Storage tab says about where the site's releases live. */
export function summarizeStorage(storage: RawSiteStorage, credentials: StorageCredentials): StorageSummary {
  const kind = storageKind(storage);
  const local = kind === 'local';
  const keys = local
    ? null
    : [
        keyVariable('Access key', storage.accessKeyEnv, credentials.accessKey),
        keyVariable('Secret key', storage.secretKeyEnv, credentials.secretKey),
      ];
  return {
    kind,
    endpoint: storage.endpoint,
    bucket: storage.bucket,
    region: regionOf(kind, storage),
    folder: local ? localFolder(storage) : null,
    keys,
  };
}

/** Whether the signing region and key variables mean anything for this kind (not for local disk). */
export function usesKeys(kind: StorageKind): boolean {
  return kind !== 'local';
}
