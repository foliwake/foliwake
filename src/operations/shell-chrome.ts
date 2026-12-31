// The `chrome` of a code release's shell (release-formats site-chrome.ts): the page paths its header and
// footer come from. Read from the release records alone: the code release record, then its shell file.
import type { SiteChrome } from '@foliwake/release-formats/site-chrome';
import { type CodeReleaseId, codeFileKey } from '@foliwake/versioned-repository/foliwake-records';

import { createSharedReader } from '../shared/record-reads.js';
import type { Store } from '../store/types.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A record of a code release is missing or malformed: whether it has chrome is not known. */
class ChromeUnreadable extends Error {}

const unreadable = (what: string) => new ChromeUnreadable(`the ${what} of the code release cannot be read`);

/** The record of a code release and its shell, as they are stored. Rejects when one of the two cannot be read. */
export async function requireShell(store: Pick<Store, 'get'>, code: string) {
  const reader = createSharedReader(store);
  const release = await reader.readCodeReleaseRecord(code as CodeReleaseId);
  if (release.status !== 'ok' || !isObject(release.value)) throw unreadable('record');
  const { shell: file } = release.value;
  if (typeof file !== 'string') throw unreadable('record');
  const shell = await reader.readRecord(codeFileKey(code as CodeReleaseId, file));
  if (shell.status !== 'ok' || !isObject(shell.value)) throw unreadable('shell file');
  return { record: release.value, shell: { value: shell.value, body: shell.body } };
}

/** The `chrome` a shell names; null: none. */
export function chromeIn(shell: Record<string, unknown>): SiteChrome | null {
  const { chrome = null } = shell;
  if (chrome !== null && !isObject(chrome)) throw unreadable('shell file');
  return chrome as SiteChrome | null;
}

/** The `chrome` of a code release's shell; null when it has none. Rejects when its records cannot be read. */
export async function requireChrome(store: Pick<Store, 'get'>, code: string | null): Promise<SiteChrome | null> {
  return code === null ? null : chromeIn((await requireShell(store, code)).shell.value);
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
