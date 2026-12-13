// The image provider of `foliwake dev`: one long-lived local provider (decode validation memoised, variants cached
// on disk in the state folder), holding source images to the site's image limit (`files.limits.image`).
import path from 'node:path';

import { stateDir } from '@foliwake/release-formats/brand';

import type { DataSettings } from '../files/kinds.js';
import { imageLimitsOf } from '../files/size-limits.js';
import { createLocalMediaProvider } from '../media/index.js';

export function devMediaProvider(cwd: string, contentRoot: string, data: DataSettings | null | undefined) {
  const cacheDir = path.join(stateDir(cwd), 'cache', 'media');
  return createLocalMediaProvider({ contentRoot, cacheDir, limits: imageLimitsOf(data) });
}
