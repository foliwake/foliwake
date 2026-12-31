// The records the review pages of an integration server are made from. They never change, so each is kept once it has
// been read, bounded by the memory they hold (createRecordCache). A read that fails is not kept, and no two callers
// wait for one read: the failure of one is not the failure of another.
import { createRecordCache } from '@foliwake/origin/bounded-map';

import type { Store } from '../store/types.js';
import { type PreviewRelease, readDescriptor, readPreviewRelease } from './release.js';

/** A connection of the server: its ID and its store. */
export interface ReviewSource {
  id: string;
  store: Pick<Store, 'get'>;
}

export function createReviewRecords() {
  const releases = createRecordCache<PreviewRelease>();
  const descriptors = createRecordCache();

  /** The records of a committed preview release. */
  async function releaseOf({ store }: ReviewSource, siteRelease: string): Promise<PreviewRelease> {
    const known = releases.get(siteRelease);
    if (known) return known;
    const release = await readPreviewRelease(store, siteRelease);
    releases.set(siteRelease, release);
    return release;
  }

  /** The component descriptor of a release's code. Two connections may run the same code: each reads its own store. */
  async function descriptorOf({ id, store }: ReviewSource, release: PreviewRelease): Promise<unknown> {
    const key = `${id}\0${release.sr.code_release}`;
    if (descriptors.has(key)) return descriptors.get(key);
    const descriptor = await readDescriptor(store, release);
    descriptors.set(key, descriptor);
    return descriptor;
  }

  return { releaseOf, descriptorOf };
}
