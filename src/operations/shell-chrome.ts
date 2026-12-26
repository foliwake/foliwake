// The `chrome` of a code release's shell (release-formats site-chrome.ts): the page paths its header and
// footer come from. Read from the release records alone: the code release record, then its shell file.
import type { SiteChrome } from '@foliwake/release-formats/site-chrome';
import { type CodeReleaseId, codeFileKey, createRawReader } from '@foliwake/versioned-repository/foliwake-records';

import type { Store } from '../store/types.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Records that are missing or malformed are no answer: a release without chrome says so by a whole shell file. */
const unreadable = (what: string): Error => new Error(`the ${what} of the code release cannot be read`);

/** The `chrome` of a code release's shell; null when it has none. Rejects when its records cannot be read. */
export async function readChrome(store: Pick<Store, 'get'>, code: string | null): Promise<SiteChrome | null> {
  if (code === null) return null;
  const reader = createRawReader(store);
  const release = await reader.readCodeReleaseRecord(code as CodeReleaseId);
  if (release.status !== 'ok' || !isObject(release.value)) throw unreadable('record');
  const { shell: file } = release.value;
  if (typeof file !== 'string') throw unreadable('record');
  const shell = await reader.readRecord(codeFileKey(code as CodeReleaseId, file));
  if (shell.status !== 'ok' || !isObject(shell.value)) throw unreadable('shell file');
  const { chrome = null } = shell.value;
  if (chrome !== null && !isObject(chrome)) throw unreadable('shell file');
  return chrome as SiteChrome | null;
}
