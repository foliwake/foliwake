// The small records one request has read (the refs, site releases, the binding), kept for that request: every part of
// a build then sees the same refs, and a site release the history walk proved is not read again by the retention
// scan. Content releases are never kept here: they are large, and each is read once and let go.
import type { GetResult, Store } from '../store/types.js';
import type { RecordRead } from './record-reads.js';

const KEPT = /^(site\.json|refs\/(live|preview)\.json|(preview\/)?site-releases\/sr_[0-9a-f]{32}\.json)$/;
const MAX_KEPT_BYTES = 256 * 1024;

export class RecordMemory {
  readonly #kept = new Map<string, GetResult>();

  #keep(key: string, result: GetResult): void {
    const small = result.status === 'missing' || result.body.byteLength <= MAX_KEPT_BYTES;
    if (small && KEPT.test(key)) this.#kept.set(key, result);
  }

  /** Remembers a typed read, and answers it. */
  remember(read: RecordRead): RecordRead {
    if (read.status === 'missing') this.#keep(read.key, { status: 'missing' });
    if (read.status === 'ok') {
      this.#keep(read.key, { status: 'ok', body: read.body, token: '', contentType: null });
    }
    return read;
  }

  /** `records` with what this request already knows answered from memory. */
  over(records: Pick<Store, 'get'>): Pick<Store, 'get'> {
    return {
      get: async (key) => {
        const known = this.#kept.get(key);
        if (known !== undefined) return known;
        const result = await records.get(key);
        this.#keep(key, result);
        return result;
      },
    };
  }
}
