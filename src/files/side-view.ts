// Views that hold a whole stored file in memory to show it: the history viewer and the integration's review. They
// refuse a file that delivery sends in parts only (data-files.ts rangesOnlyAbove), by its size, before they read it.
import path from 'node:path';

import { isRangesOnly, rangesOnlyAbove } from '@foliwake/release-formats/data-files';

import type { Store } from '../store/types.js';

/** The one line a view answers instead of such a file. */
export const NOT_SENT_WHOLE = 'This file is too large to open here; the site sends it in parts only.\n';

/**
 * Whether the stored media file `key` is delivered by ranges only. Other formats cost no store read. A store that
 * cannot tell a size cannot show that the file is a small one, so the answer is yes. A missing object: no.
 */
export async function isSentInPartsOnly(store: Pick<Store, 'head'>, key: string): Promise<boolean> {
  const extension = path.extname(key).toLowerCase();
  if (rangesOnlyAbove(extension) === null) return false;
  if (!store.head) return true;
  const facts = await store.head(key);
  return facts.status === 'ok' && isRangesOnly(extension, facts.size);
}
