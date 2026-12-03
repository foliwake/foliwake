// The body of a historical page and its site chrome (release-formats site-chrome.ts), each read from the
// version's own content release and verified against its recorded digest: a fragment is never taken
// from today's site.
import { type ChromeHtml, pageChromePaths, readPageChrome } from '@foliwake/release-formats/site-chrome';

import { digestBytes } from '../shared/canonical.js';
import type { ShellRecord } from '../publish/code.js';
import type { ContentEntry } from '../publish/records.js';
import { readObject } from './origin-records.js';
import { HistoryProblem, type ReleaseView, type SiteState } from './origin-types.js';
import { type RewriteResult, rewriteBody } from './rewrite.js';

/** The stored body of the entry at `path`, digest-checked, with its links rewritten to this version. */
export async function historicalBody(state: SiteState, path: string, entry: ContentEntry): Promise<RewriteResult> {
  const stored = await readObject(state, `blobs/sha256/${String(entry.body).replace(/^sha256:/, '')}`);
  if (!stored) throw new HistoryProblem(404, 'missing-object', `The stored body of ${path} is missing from storage.`);
  if (digestBytes(stored) !== entry.body) {
    throw new HistoryProblem(500, 'integrity', `The stored body of ${path} failed its digest check.`);
  }
  return rewriteBody(stored.toString('utf8'), state.hosts);
}

/** The header and footer of a page of this version; null for a shell without `chrome`. */
export async function historicalChrome(
  state: SiteState,
  view: ReleaseView,
  shell: ShellRecord,
  entry: ContentEntry,
): Promise<ChromeHtml | null> {
  if (!shell.chrome) return null;
  const { entries } = view.cr;
  const find = (path: string): ContentEntry | null => (Object.hasOwn(entries, path) ? (entries[path] ?? null) : null);
  const paths = pageChromePaths(shell.chrome, entry.metadata.fields);
  const read = async (fragment: ContentEntry, _slot: string, path: string) =>
    (await historicalBody(state, path, fragment)).html;
  return readPageChrome(paths, find, read);
}
