// The `chrome` of a code release's shell (release-formats site-chrome.ts): the page paths its header and
// footer come from. Read from the release records alone: the code release record, then its shell file.
import type { SiteChrome } from '@foliwake/release-formats/site-chrome';
import { type CodeReleaseId, codeFileKey, createRawReader } from '@foliwake/versioned-repository/foliwake-records';

import type { Store } from '../store/types.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A record of a code release is missing or malformed: whether it has chrome is not known. */
class ChromeUnreadable extends Error {}

const unreadable = (what: string) => new ChromeUnreadable(`the ${what} of the code release cannot be read`);

/** The `chrome` of a code release's shell; null when it has none. Rejects when its records cannot be read. */
export async function requireChrome(store: Pick<Store, 'get'>, code: string | null): Promise<SiteChrome | null> {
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

/** The same for a caller that goes on without: null also when a record is missing or malformed. */
export async function readChrome(store: Pick<Store, 'get'>, code: string | null): Promise<SiteChrome | null> {
  try {
    return await requireChrome(store, code);
  } catch (error) {
    if (error instanceof ChromeUnreadable) return null;
    throw error;
  }
}
