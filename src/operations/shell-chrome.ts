// The `chrome` of a code release's shell (release-formats site-chrome.ts): the page paths its header and
// footer come from. Read from the release records alone: the code release record, then its shell file.
import type { SiteChrome } from '@foliwake/release-formats/site-chrome';
import { type CodeReleaseId, codeFileKey, createRawReader } from '@foliwake/versioned-repository/foliwake-records';

import type { Store } from '../store/types.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The `chrome` of a code release's shell; null without one, or when its records cannot be read. */
export async function readChrome(store: Pick<Store, 'get'>, code: string | null): Promise<SiteChrome | null> {
  if (code === null) return null;
  const reader = createRawReader(store);
  const release = await reader.readCodeReleaseRecord(code as CodeReleaseId);
  if (release.status !== 'ok' || !isObject(release.value) || typeof release.value.shell !== 'string') return null;
  const shell = await reader.readRecord(codeFileKey(code as CodeReleaseId, release.value.shell));
  if (shell.status !== 'ok' || !isObject(shell.value) || !isObject(shell.value.chrome)) return null;
  return shell.value.chrome as SiteChrome;
}
