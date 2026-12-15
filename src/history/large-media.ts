// The availability check of a media file that the history origin does not hold in memory (files/side-view.ts): its
// bytes are hashed as they arrive from the store.
import { createHash } from 'node:crypto';

import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import type { Availability } from './origin-types.js';

type Problem = Availability['problems'][number]['problem'];

async function sha256Of(key: string, bytes: ReadableStream<Uint8Array>): Promise<string> {
  const hasher = createHash('sha256');
  try {
    for await (const chunk of bytes) hasher.update(chunk);
  } catch (error) {
    throw new StoreError('unavailable', `get ${key}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return hasher.digest('hex');
}

/** What is wrong with the stored file `media/<sha256>.<ext>`; null when its bytes are the ones it is named after. */
export async function largeMediaProblem(store: Pick<Store, 'getStream'>, key: string): Promise<Problem | null> {
  if (!store.getStream) return 'unreadable';
  const opened = await store.getStream(key);
  if (opened.status !== 'ok') return 'missing';
  const sha256 = await sha256Of(key, opened.stream);
  return key.startsWith(`media/${sha256}.`) ? null : 'corrupt';
}
