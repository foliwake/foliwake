// What is known of a content root nobody changes without looking at it: the manifests of its snapshots list every
// file with the digest of its bytes (sources/snapshot-manifest.ts). A build that is given this lists no folder, and
// with a page cache it opens a page only when the cache does not have it (page-cache.ts).
import path from 'node:path';

import type { Digest } from '../shared/canonical.js';
import type { BuildSiteOptions } from './site.js';

export interface KnownFiles {
  /** Every Markdown file of the root, relative to it with `/`; none below a name that begins with `.`. */
  pages: readonly string[];
  /** The digest of each page of a snapshot, by the same name. A page without one (a copied folder's) is read. */
  digests: ReadonlyMap<string, Digest>;
}

const absoluteOf = (root: string, file: string): string => path.join(root, ...file.split('/'));

/** The options of a build of `root` that knows its files; none when it does not. */
export function knownReading(
  root: string,
  known: KnownFiles | null | undefined,
): Pick<BuildSiteOptions, 'files' | 'digestOf'> {
  if (!known) return {};
  const digests = new Map<string, Digest>();
  for (const [file, digest] of known.digests) digests.set(absoluteOf(root, file), digest);
  return { files: known.pages.map((file) => absoluteOf(root, file)), digestOf: (file) => digests.get(file) };
}
