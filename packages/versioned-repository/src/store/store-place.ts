// Where a store handle keeps its objects, as one name for every handle that reaches them (the catalog keys its
// process state by it). An S3 store is named by the URL its requests are built on (s3-address.ts, the same function
// the transport uses): the endpoint's origin as the anchor, and the path of its bucket URL, then the prefixes of views
// over it encoded as the transport encodes keys. So two handles share a place exactly when their object URLs are one;
// an endpoint that has more than one spelling is refused when the store is made. A folder is named by its real path
// (one that does not exist yet by the real path of its nearest existing parent and the rest). A prefixed view adds
// its prefix to the place of its base. Any other handle is its own place (its object identity).
import { realpathSync } from 'node:fs';
import path from 'node:path';

import { prefixedPlace } from './prefixed.js';
import { encodeSegments, s3BucketUrl, s3EndpointBase } from './s3-address.js';
import type { Store } from './types.js';

export interface StorePlace {
  /** The name of the objects, or the handle itself when it has no name. */
  anchor: string | object;
  /** The prefixes of prefixed views between the handle and its anchor, joined. */
  prefix: string;
}

/** The place of an S3 bucket: the endpoint's origin, and the path of the bucket's URL below it. */
function bucketPlace(endpoint: string, bucket: string): StorePlace {
  const base = s3EndpointBase(endpoint);
  const { origin } = new URL(base);
  return { anchor: `s3:${origin}`, prefix: `${s3BucketUrl(base, bucket).slice(origin.length + 1)}/` };
}

/** The real path of a folder; for one that does not exist yet, the real path of its nearest existing parent. */
function folderAddress(root: string): string {
  const missing: string[] = [];
  for (let at = path.resolve(root); ; at = path.dirname(at)) {
    try {
      return path.join(realpathSync(at), ...missing);
    } catch {
      if (path.dirname(at) === at) return path.resolve(root);
      missing.unshift(path.basename(at));
    }
  }
}

/** The place of a handle that is no view: a bucket, a folder, or the handle itself. */
function basePlace(store: Store): StorePlace {
  const fields = store as Partial<{ endpoint: unknown; bucket: unknown; root: unknown }>;
  if (store.kind === 's3' && typeof fields.endpoint === 'string' && typeof fields.bucket === 'string') {
    return bucketPlace(fields.endpoint, fields.bucket);
  }
  if (typeof fields.root === 'string') return { anchor: `folder:${folderAddress(fields.root)}`, prefix: '' };
  return { anchor: store, prefix: '' };
}

/** The place of a handle: through every prefixed view down to the store it was made over. */
export function storePlace(store: Store): StorePlace {
  const view = prefixedPlace(store);
  if (view !== null) {
    const below = storePlace(view.base);
    const encoded = typeof below.anchor === 'string' && below.anchor.startsWith('s3:');
    return { anchor: below.anchor, prefix: below.prefix + (encoded ? encodeSegments(view.prefix) : view.prefix) };
  }
  return basePlace(store);
}
