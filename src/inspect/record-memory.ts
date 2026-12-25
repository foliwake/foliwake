// The small records one request has read (the refs and site releases), kept for that request: every part of a build
// then sees the same refs, and a site release the history walk proved is not read again by the retention scan.
// Content releases are never kept here: they are large, and each is read once and let go.
//
// A ref can change between two reads, so the first observation of it is the request's only one, whatever it was: a
// ref that failed, is invalid or is too large stays so for every part of the build.
import type { GetResult, Store } from '../store/types.js';
import { type RecordRead, asGetResult } from './record-reads.js';

const REF = /^refs\/(live|preview)\.json$/;
const SITE_RELEASE = /^(preview\/)?site-releases\/sr_[0-9a-f]{32}\.json$/;
const MAX_KEPT_BYTES = 256 * 1024;

const isSmall = (result: GetResult): boolean => result.status === 'missing' || result.body.byteLength <= MAX_KEPT_BYTES;

export class RecordMemory {
  /** Key → the answer of its first read; it throws what that read threw. */
  readonly #kept = new Map<string, () => GetResult>();

  /** Remembers a typed read, and answers it. */
  remember(read: RecordRead): RecordRead {
    if (REF.test(read.key)) this.#kept.set(read.key, () => asGetResult(read));
    else if (read.status === 'missing' || read.status === 'ok') this.#keepRelease(read.key, asGetResult(read));
    return read;
  }

  #keepRelease(key: string, result: GetResult): void {
    if (SITE_RELEASE.test(key) && isSmall(result)) this.#kept.set(key, () => result);
  }

  /** `records` with what this request already knows answered from memory. */
  over(records: Pick<Store, 'get'>): Pick<Store, 'get'> {
    return {
      get: async (key) => {
        const known = this.#kept.get(key);
        if (known !== undefined) return known();
        const result = await records.get(key);
        this.#keepRelease(key, result);
        return result;
      },
    };
  }
}
