// The file limits a site works with (`sites.status` `files`): each kind's (images too) effective limit, what the
// site set, the registry's default and the installation's ceiling; the release total and its ceiling; and the
// Worker's default delivery ceiling, a safety limit that no file setting changes. Null on a site without
// `files`, or when its settings cannot be read.
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';

import { type DataSettings, FILE_KINDS } from '../../files/kinds.js';
import { DEFAULT_RELEASE_CEILING_BYTES, limitOf } from '../../files/size-limits.js';
import type { CoreRuntime } from '../runtime.js';

/** The largest file a Worker host delivers by default (its `MAX_ASSET_BYTES` may set another). */
const WORKER_MAX_BYTES = WORKER_READ_LIMITS.maxAssetBytes;

function kindStatus(kind: (typeof FILE_KINDS)[number], data: DataSettings) {
  const limit = limitOf(kind, data);
  return {
    maxBytes: limit.maxBytes,
    siteMaxBytes: limit.siteMaxBytes,
    defaultBytes: kind.maxBytes,
    ceilingBytes: limit.ceilingBytes,
    /** A file at this limit may be over what a Worker host delivers. */
    overWorkerCeiling: limit.maxBytes > WORKER_MAX_BYTES,
  };
}

function statusOf(data: DataSettings) {
  return {
    maxReleaseBytes: data.maxReleaseBytes,
    releaseCeilingBytes: data.releaseCeilingBytes ?? DEFAULT_RELEASE_CEILING_BYTES,
    workerMaxBytes: WORKER_MAX_BYTES,
    limits: Object.fromEntries(FILE_KINDS.map((kind) => [kind.id, kindStatus(kind, data)])),
  };
}

/** The site's file limits for its status; null without the `files` setting. */
export async function fileLimitsStatus(runtime: CoreRuntime, siteId: string) {
  try {
    const data = (await runtime.siteSettings(siteId)).data;
    return data ? statusOf(data) : null;
  } catch {
    return null;
  }
}
