// The result of a preview job counted against what the site showed before it: the previous preview,
// or live when there was none. The syncs a job runs first only count what they fetched just now; a
// push or a sync made earlier (the CLI, a source's own update) would make a preview that adds pages
// report «already up to date». The pages are compared by entry, as the release view compares preview
// and live (release.ts); the syncs still report the files they deferred and the pages they touched.
import type { ContentOperationOutcome, runContentOperation } from '../operations/content-operation.js';
import type { CredentialedSite } from '../sites/config.js';
import { unreadBlockLines } from '../publish/unread-block-warnings.js';
import { withLeftOutLines } from './language-lines.js';

export { withLeftOutLines };
import { type PreviewChanges, mergeChanges } from './preview-changes.js';
import { abortableStore } from './checks.js';
import { sameEntry } from './release-entry.js';
import { type Channel, channel } from './release.js';

type Entries = Channel['entries'];

/** How long one read of a channel may take; a slower store leaves the result to the syncs' count. */
const READ_MS = 30_000;

const readChannel = (site: CredentialedSite, name: 'live' | 'preview') =>
  channel(abortableStore(site.store, AbortSignal.timeout(READ_MS), READ_MS), name);

/** The pages a preview changed, and what they were compared with. */
export interface PageChanges {
  changed: string[];
  added: string[];
  removed: string[];
  /** `preview`: the previous preview; `live`: live (there was no preview); `nothing`: neither existed. */
  against: 'preview' | 'live' | 'nothing';
}

export type ComparedOutcome = ContentOperationOutcome & { pageChanges?: PageChanges | null };

/** The pages of `after` that `before` does not have, has elsewhere or with other content, and those it lost. */
export function comparePages(before: Entries | null, after: Entries, against: PageChanges['against']): PageChanges {
  const was = before ?? new Map();
  const changed: string[] = [];
  const added: string[] = [];
  for (const [pageId, now] of after) {
    const old = was.get(pageId);
    if (!old) added.push(pageId);
    else if (old.path !== now.path || !sameEntry(old.entry, now.entry)) changed.push(pageId);
  }
  const removed = [...was.keys()].filter((pageId) => !after.has(pageId));
  return { changed: changed.sort(), added: added.sort(), removed: removed.sort(), against };
}

/** What a preview is compared with: the previous preview, else live, else nothing. */
async function baseline(site: CredentialedSite): Promise<{ entries: Entries | null; against: PageChanges['against'] }> {
  const preview = await readChannel(site, 'preview');
  if (preview) return { entries: preview.entries, against: 'preview' };
  const live = await readChannel(site, 'live');
  return live ? { entries: live.entries, against: 'live' } : { entries: null, against: 'nothing' };
}

/**
 * The outcome with the blocks its pages show as text, and the pages its languages leave out, among the warnings: the
 * dashboard shows lines.
 */
const withUnreadBlocks = (outcome: ContentOperationOutcome): ContentOperationOutcome =>
  withLeftOutLines({ ...outcome, warnings: [...outcome.warnings, ...unreadBlockLines(outcome.result)] });

/**
 * Runs a preview and compares its pages with the baseline read before it. Reading either side never
 * fails the job: without them the result is the syncs' own count (`pageChanges` null).
 */
export async function runComparedPreview(
  run: typeof runContentOperation,
  site: CredentialedSite,
  request: Parameters<typeof runContentOperation>[1],
): Promise<ComparedOutcome> {
  const before = await baseline(site).catch(() => null);
  const outcome = withUnreadBlocks(await run(site, request));
  if (!before) return { ...outcome, pageChanges: null };
  const after = await readChannel(site, 'preview').catch(() => null);
  return { ...outcome, pageChanges: after ? comparePages(before.entries, after.entries, before.against) : null };
}

/** A preview job's result: its pages against the baseline (when read), with the syncs' deferred and touched pages. */
export function previewResultChanges(
  outcome: ComparedOutcome,
  synced: readonly PreviewChanges[],
): PreviewChanges | null {
  const fetched = synced.length ? mergeChanges(synced) : null;
  const pages = outcome.pageChanges;
  if (!pages) return fetched;
  return { ...pages, deferred: fetched?.deferred ?? [], affected: fetched?.affected ?? [] };
}
