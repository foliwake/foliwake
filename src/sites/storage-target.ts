// Where a site's storage could go, as the owner names it (a kind and its few fields), turned into the
// `storage` entry the configuration loader reads. Variables are named, never given: the entry holds the
// names of the key variables, and the loader reads their values like for any other site.
import { R2_REGION, r2Endpoint, s3Endpoint, type StorageKind } from '../shared/storage-kind.js';
import type { JsonObject } from './store/types.js';

/** The key variables of an S3-compatible target, by name. */
interface NamedKeys {
  bucket: string;
  keyIdEnv: string;
  secretEnv: string;
}

export type StorageTargetInput =
  | { kind: 'local' }
  | ({ kind: 'r2'; accountId: string } & NamedKeys)
  | ({ kind: 's3'; region: string } & NamedKeys)
  | ({ kind: 'other'; endpoint: string; region: string } & NamedKeys);

/** This installation's local storage for one site: its `file:` endpoint and the folder (bucket) name. */
export interface LocalStoragePlace {
  endpoint: string;
  bucket: string;
}

/** A field of the target that does not make a storage entry, by its input name. */
export interface TargetProblem {
  field: 'accountId' | 'region';
  message: string;
}

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

/** The bucket name of a site's local folder when no template names one: the site ID, made long enough. */
export function localBucketName(siteId: string): string {
  const name = siteId.toLowerCase();
  return BUCKET.test(name) ? name : `foliwake-${name}`;
}

function keysOf(target: NamedKeys): JsonObject {
  return { bucket: target.bucket, accessKeyEnv: target.keyIdEnv, secretKeyEnv: target.secretEnv };
}

/** The endpoint and signing region of an S3-compatible target, or the field that is wrong. */
function addressOf(target: Exclude<StorageTargetInput, { kind: 'local' }>): JsonObject | TargetProblem {
  if (target.kind === 'other') return { endpoint: target.endpoint, region: target.region };
  if (target.kind === 'r2') {
    const endpoint = r2Endpoint(target.accountId);
    if (endpoint) return { endpoint, region: R2_REGION };
    return { field: 'accountId', message: 'is not a Cloudflare account ID' };
  }
  const endpoint = s3Endpoint(target.region);
  if (endpoint) return { endpoint, region: target.region };
  return { field: 'region', message: 'is not an AWS region name' };
}

const isProblem = (value: JsonObject | TargetProblem): value is TargetProblem => 'field' in value;

/**
 * The `storage` entry of a target. `local`: the installation's local place for this site, which the caller
 * has resolved (null when it has none: the caller refuses before asking).
 */
export function storageEntryOf(
  target: StorageTargetInput,
  local: LocalStoragePlace | null,
): JsonObject | TargetProblem {
  if (target.kind === 'local') {
    if (!local) return { field: 'region', message: 'local storage is not available' };
    return { endpoint: local.endpoint, bucket: local.bucket };
  }
  const address = addressOf(target);
  if (isProblem(address)) return address;
  return { ...address, ...keysOf(target) };
}

export { isProblem as isTargetProblem };

/** The kind a target names. */
export const kindOfTarget = (target: StorageTargetInput): StorageKind => target.kind;
