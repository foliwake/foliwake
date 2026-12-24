// Where a store handle keeps its objects, as one name for every handle that reaches them (the catalog keys its
// process state by it): an S3 bucket by its endpoint's effective URL (scheme and host in lower case, a default port
// dropped, trailing slashes dropped) and its bucket; a folder by its real path; a prefixed view by the place of its
// base and the prefixes below it. Any other handle is its own place (its object identity).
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

/** The effective address of an S3 endpoint: what a request URL is built on. */
function endpointAddress(endpoint: string): string {
  const url = new URL(endpoint);
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${pathname}`;
}

/** The real path of a folder; its resolved path while it does not exist yet. */
function folderAddress(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

/** The name of the objects a handle reaches, when it has one. */
function nameOf(store: Store): string | null {
  const fields = store as Partial<{ endpoint: unknown; bucket: unknown; root: unknown }>;
  if (store.kind === 's3' && typeof fields.endpoint === 'string' && typeof fields.bucket === 'string') {
    return `s3:${endpointAddress(fields.endpoint)}#${fields.bucket}`;
  }
  return typeof fields.root === 'string' ? `folder:${folderAddress(fields.root)}` : null;
}

/** The place of a handle: through every prefixed view down to the store it was made over. */
export function storePlace(store: Store): StorePlace {
  const view = prefixedPlace(store);
  if (view !== null) {
    const below = storePlace(view.base);
    return { anchor: below.anchor, prefix: below.prefix + view.prefix };
  }
  return { anchor: nameOf(store) ?? store, prefix: '' };
}
