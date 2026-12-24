// Where a store handle keeps its objects, as one name for every handle that reaches them (the catalog keys its
// process state by it). An S3 store is named by the effective URL of its objects, as the adapter builds it: the
// origin of its endpoint (scheme and host in lower case, a default port dropped) as the anchor, and one path below
// it of the endpoint's path, the bucket and the prefixes of views over it, each segment percent-encoded the way a
// request URL carries it. An endpoint that carries a bucket in its path and a bucket that carries a prefix are one
// place when their object URLs are one; a `/` encoded inside a segment stays another place than a segment break. A
// folder is named by its real path (one that does not exist yet by the real path of its nearest existing parent and
// the rest). A prefixed view adds its prefix to the place of its base. Any other handle is its own place (its object
// identity).
import { realpathSync } from 'node:fs';
import path from 'node:path';

import { prefixedPlace } from './prefixed.js';
import type { Store } from './types.js';

export interface StorePlace {
  /** The name of the objects, or the handle itself when it has no name. */
  anchor: string | object;
  /** The prefixes of prefixed views between the handle and its anchor, joined. */
  prefix: string;
}

/** A segment of a URL path in one spelling: decoded, then encoded as a request URL carries it. */
function canonicalSegment(segment: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(segment));
  } catch {
    return segment;
  }
}

/** The segments of an endpoint's path, as the adapter joins them (trailing slashes dropped, inner ones kept). */
const endpointSegments = (pathname: string): string[] => pathname.replace(/\/+$/, '').split('/').slice(1);

/** A key prefix as a request URL carries it: each segment percent-encoded, as the adapter encodes keys. */
const encodedPrefix = (prefix: string): string => prefix.split('/').map(encodeURIComponent).join('/');

/** The place of an S3 bucket: the endpoint's origin, and the endpoint's path with the bucket, encoded. */
function bucketPlace(endpoint: string, bucket: string): StorePlace {
  const url = new URL(endpoint);
  const segments = [...endpointSegments(url.pathname).map(canonicalSegment), encodeURIComponent(bucket)];
  return { anchor: `s3:${url.origin}`, prefix: `${segments.join('/')}/` };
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
    return { anchor: below.anchor, prefix: below.prefix + (encoded ? encodedPrefix(view.prefix) : view.prefix) };
  }
  return basePlace(store);
}
