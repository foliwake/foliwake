// Views that hold a whole stored file in memory to show it: the history viewer and the integration's review. Before
// they read a file they refuse one that delivery sends in parts only (data-files.ts rangesOnlyAbove), by its size, and
// every file that is never held whole (download-only.ts isNeverHeldWhole): a download or a video, of any size.
import path from 'node:path';

import { isRangesOnly, rangesOnlyAbove } from '@foliwake/release-formats/data-files';
import { isDownloadOnly, isNeverHeldWhole } from '@foliwake/release-formats/download-only';

import type { Store } from '../store/types.js';

/** The one line a view answers instead of a file sent in parts only, and instead of a download. */
export const NOT_SENT_WHOLE = 'This file is too large to open here; the site sends it in parts only.\n';
export const ONLY_DOWNLOADED = 'This file is a download and is not sent here; download it from the site.\n';

export const NOT_HELD_WHOLE = 'This file is a video and is not sent here; open it on the site.\n';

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

/** Why a view that holds files whole does not send the stored media file `key`: its one line; null when it may. */
export async function viewRefusal(store: Pick<Store, 'head'>, key: string): Promise<string | null> {
  if (isDownloadOnly(key)) return ONLY_DOWNLOADED;
  if (isNeverHeldWhole(key)) return NOT_HELD_WHOLE;
  return (await isSentInPartsOnly(store, key)) ? NOT_SENT_WHOLE : null;
}
