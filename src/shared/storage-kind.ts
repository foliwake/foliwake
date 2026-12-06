// Where a site's storage is, read from its endpoint: this server's disk (a `file:` endpoint),
// Cloudflare R2, AWS S3 or another S3-compatible service. One rule for the engine and the dashboard:
// admin-ui imports this file as it is, so it has no imports and uses structural types only.

export type StorageKind = 'local' | 'r2' | 's3' | 'other';

export const STORAGE_KINDS: readonly StorageKind[] = ['local', 'r2', 's3', 'other'];

/** The region R2 signs requests with. */
export const R2_REGION = 'auto';

/** The region the engine signs with when the storage entry names none (src/sites/config-resolve.ts). */
export const DEFAULT_REGION = 'us-east-1';

/** What the rule reads of a storage entry. */
export interface StorageLocation {
  endpoint: string;
  region?: string | null | undefined;
}

const R2_HOST = /\.r2\.cloudflarestorage\.com$/i;
const AWS_HOST = /(^|\.)amazonaws\.com$/i;
/** `s3.eu-west-1.amazonaws.com`, `s3-eu-west-1.amazonaws.com`, `bucket.s3.eu-west-1.amazonaws.com`. */
const AWS_REGION = /(?:^|\.)s3[.-]([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com$/i;
/** A Cloudflare account ID: 32 hexadecimal characters. */
const R2_ACCOUNT = /^[0-9a-f]{32}$/;
/** An AWS region name such as `eu-west-1`. */
const AWS_REGION_NAME = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

function hostOf(endpoint: string): string | null {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return null;
  }
}

function isLocalEndpoint(endpoint: string): boolean {
  return /^file:/i.test(endpoint);
}

/** The kind of storage an endpoint names; without an endpoint, a region alone means AWS S3. */
export function storageKind(storage: StorageLocation): StorageKind {
  const endpoint = storage.endpoint.trim();
  if (!endpoint) return storage.region ? 's3' : 'other';
  if (isLocalEndpoint(endpoint)) return 'local';
  const host = hostOf(endpoint);
  if (host && R2_HOST.test(host)) return 'r2';
  if (host && AWS_HOST.test(host)) return 's3';
  return 'other';
}

/** The region an AWS S3 endpoint names in its host, or null (another service, or none named). */
export function awsRegionOf(endpoint: string): string | null {
  return AWS_REGION.exec(hostOf(endpoint.trim()) ?? '')?.[1] ?? null;
}

/** The R2 endpoint of a Cloudflare account; null when the account ID is not 32 hexadecimal characters. */
export function r2Endpoint(accountId: string): string | null {
  return R2_ACCOUNT.test(accountId) ? `https://${accountId}.r2.cloudflarestorage.com` : null;
}

/** The AWS S3 endpoint of a region; null when the name is not an AWS region name. */
export function s3Endpoint(region: string): string | null {
  return AWS_REGION_NAME.test(region) ? `https://s3.${region}.amazonaws.com` : null;
}

/**
 * The region requests are signed with: the written one, else the one the kind implies (R2 `auto`,
 * AWS S3 the endpoint's region), else the engine's default. Null for local disk, which signs nothing.
 */
export function signingRegion(storage: StorageLocation): string | null {
  const kind = storageKind(storage);
  if (kind === 'local') return null;
  if (storage.region) return storage.region;
  if (kind === 'r2') return R2_REGION;
  if (kind === 's3') return awsRegionOf(storage.endpoint) ?? DEFAULT_REGION;
  return DEFAULT_REGION;
}

/** Whether key variables (and a signing region) mean anything for this kind: not for local disk. */
export function usesKeys(kind: StorageKind): boolean {
  return kind !== 'local';
}
