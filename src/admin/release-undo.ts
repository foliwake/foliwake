// What «Undo» on Pages goes back to: the version that the last publication of pages replaced. It is offered only when
// that version has pages of its own. The version before a first publication is empty: going back to it would take the
// site offline, and that is never a mere «Undo» (History and the confirmation say what it does).
//
// Most publications leave other pages of live as they were, and then the version before had them too: nothing is read.
// Only when a publication took in every page of live are the records of the version before read.
import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';
import type { ContentReleaseId, SiteReleaseId } from '@foliwake/versioned-repository/foliwake-records';

import { ordinaryPages } from '../operations/rollback-shared.js';
import type { Store } from '../store/types.js';
import { isObject } from './config-file.js';
import { readChrome } from './release-chrome.js';

/** The operation that made a site release, as its record names it. */
export interface MadeBy {
  kind: string | null;
  /** The pages it was asked for. */
  pages: ReadonlySet<string>;
  parent: string | null;
}

export function madeByOf(record: unknown): MadeBy {
  const release = isObject(record) ? record : {};
  const operation = isObject(release.operation) ? release.operation : {};
  const pages = Array.isArray(operation.pages) ? operation.pages.map(String) : [];
  return {
    kind: typeof operation.kind === 'string' ? operation.kind : null,
    pages: new Set(pages),
    parent: typeof release.parent === 'string' ? release.parent : null,
  };
}

interface Live {
  generation: number;
  entries: ReadonlyMap<string, unknown>;
  madeBy: MadeBy;
}

/** The pages of their own that the release `id` serves (its header and footer are not counted). */
async function pagesIn(store: Store, id: string): Promise<number> {
  const reader = createRawReader(store);
  const release = await reader.readSiteReleaseRecord('live', id as SiteReleaseId);
  if (release.status !== 'ok' || !isObject(release.value)) throw new Error('the version before is unreadable');
  const { content_release: contentId, code_release: code } = release.value;
  const content = await reader.readContentReleaseRecord('live', contentId as ContentReleaseId);
  if (content.status !== 'ok' || !isObject(content.value) || !isObject(content.value.entries)) {
    throw new Error('the pages of the version before are unreadable');
  }
  const entries = content.value.entries as Parameters<typeof ordinaryPages>[0]['entries'];
  return ordinaryPages({ chrome: await readChrome(store, typeof code === 'string' ? code : null), entries });
}

/**
 * The version before the last publication. Null: live was made another way, that version has no page, or it cannot be
 * read. `shared`: whether a page is the header or footer of others.
 */
export async function undoOf(
  store: Store,
  live: Live,
  shared: (pageId: string) => boolean,
): Promise<{ generation: number } | null> {
  const { kind, pages, parent } = live.madeBy;
  if (kind !== 'content_publish' || parent === null) return null;
  const before = { generation: live.generation - 1 };
  const isUntouched = (pageId: string) => !pages.has(pageId) && !shared(pageId);
  if ([...live.entries.keys()].some(isUntouched)) return before;
  const count = await pagesIn(store, parent).catch(() => 0);
  return count > 0 ? before : null;
}
