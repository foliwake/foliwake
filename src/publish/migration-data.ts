// What a migration preview builds bound pages from, and which of them show data read again (structured-content.md
// §6.8). Each selected live page is built from its own bound versions when they can answer under the rules of the
// new code. Any other collection of the page is read again under that code. Which pages that made show other data
// is found afterwards from the bindings themselves: a page whose prepared binding names another version of a
// collection than its live binding does. Those pages are listed on the operation (COLLECTION_NEEDS_SYNC) and in the
// migration review, completely, so an automatic release holds and a person reviews them. So are the live pages whose
// pictures of the media catalog changed (changedPictures): a migration binds the versions that are current.
import { isDeepStrictEqual } from 'node:util';

import { digestOf } from '@foliwake/tabular-core';

import { bindingsOf } from '../bindings/records.js';
import type { PinnedVersions } from '../collections/stored-versions.js';
import type { BlockDefinitionWarning } from './code-change-warnings.js';
import { listPages } from './code-change-warnings.js';
import { boundGroups } from './collection-warnings.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentEntry } from './records.js';

type CodeCore = Pick<PublisherCore, 'store' | 'readStoredRecord'>;
type BoundEntry = Pick<ContentEntry, 'page_id' | 'metadata'>;

const key = (name: string, version: string) => `${name}\n${version}`;

/** What a migration preview builds the selected live pages from. */
export interface MigrationPins {
  /** Page ID → its bound versions that can answer under the new code, with that code's mapping. */
  pins: Map<string, PinnedVersions>;
  /** Collection and version → why the version cannot answer under the new code (the code has the collection). */
  why: Map<string, string>;
}

/**
 * The versions a migration preview builds the live pages of `pages` from: each page's own bound versions when they
 * can answer under the rules of `cdId`. A collection the code no longer has is neither pinned nor explained here: a
 * reference to it is an error on its page.
 */
export async function migrationPins(
  core: CodeCore,
  entries: Iterable<BoundEntry>,
  pages: readonly string[],
  cdId: CodeReleaseId,
): Promise<MigrationPins> {
  const selected = new Set(pages);
  const live = [...entries].filter((entry) => selected.has(entry.page_id));
  const fitting = new Map<string, string>();
  const why = new Map<string, string>();
  for (const group of await boundGroups(core, live, cdId)) {
    for (const version of group.versions) {
      if (group.why === null) fitting.set(key(group.name, version), group.code!.mapping);
      else if (group.code !== null) why.set(key(group.name, version), group.why);
    }
  }
  const pins = new Map<string, PinnedVersions>();
  for (const { page_id: pageId, metadata } of live) {
    const versions = bindingsOf(metadata).entities?.versions ?? {};
    const pinned = Object.entries(versions).flatMap(([name, version]) => {
      const mapping = fitting.get(key(name, version));
      return mapping === undefined ? [] : [[name, { version, mapping: mapping as `sha256:${string}` }] as const];
    });
    if (pinned.length > 0) pins.set(pageId, Object.fromEntries(pinned));
  }
  return { pins, why };
}

/** The pages of one collection whose data was read again, and the versions they had and have now. */
export interface RefreshedCollection {
  collection: string;
  /** Every such page, sorted: never capped. */
  pages: string[];
  /** Page ID → [live version, prepared version]; the live version is null when live did not show the collection. */
  versions: Record<string, [string | null, string]>;
}

const versionsOf = (entry: BoundEntry | undefined) => bindingsOf(entry?.metadata ?? {}).entities?.versions ?? {};

/**
 * The live pages whose prepared binding names another version of a collection than their live binding, or a
 * collection their live binding does not name (a newly displayed `ref`, say): what they show of it was read under the
 * new code, not kept. A page that no longer shows the collection, that kept its version, or that is not live, is not
 * listed. Sorted by collection.
 */
export function refreshedData(live: Iterable<BoundEntry>, prepared: Iterable<BoundEntry>): RefreshedCollection[] {
  const before = new Map([...live].map((entry) => [entry.page_id, entry]));
  const byCollection = new Map<string, RefreshedCollection>();
  for (const entry of prepared) {
    const live = before.get(entry.page_id);
    if (live === undefined) continue; // a page that joins the site is another gate's
    const was = versionsOf(live);
    for (const [name, version] of Object.entries(versionsOf(entry))) {
      const old = Object.hasOwn(was, name) ? was[name]! : null;
      if (old === version) continue;
      const item = byCollection.get(name) ?? { collection: name, pages: [], versions: {} };
      item.pages.push(entry.page_id);
      item.versions[entry.page_id] = [old, version];
      byCollection.set(name, item);
    }
  }
  const sorted = [...byCollection.values()].sort((a, b) => (a.collection < b.collection ? -1 : 1));
  return sorted.map((item) => ({ ...item, pages: [...new Set(item.pages)].sort() }));
}

/**
 * The live pages whose pictures and linked files of the media catalog are others in the preview than on live, sorted:
 * another version, another alt text taken, one more or fewer. A migration binds what is current when it is prepared
 * (media-catalog.md §7.4), so a person reviews these.
 */
export function changedPictures(live: Iterable<BoundEntry>, prepared: Iterable<BoundEntry>): string[] {
  const assetsOf = ({ metadata }: BoundEntry) => ({ assets: bindingsOf(metadata).assets });
  const before = new Map([...live].map((entry) => [entry.page_id, entry]));
  const changed = [...prepared].filter((entry) => {
    const was = before.get(entry.page_id);
    return was !== undefined && !isDeepStrictEqual(assetsOf(was), assetsOf(entry));
  });
  return changed.map((entry) => entry.page_id).sort();
}

/** What the result of a migration preview says about them. */
export const picturesNote = (pages: readonly string[]): string[] =>
  pages.length === 0
    ? []
    : [
        'Link other files or show other pictures of the media catalog than live does, review them: ' +
          `${listPages(pages).named}.`,
      ];

/** Why the old versions of one refreshed collection could not be reused, each reason once. */
function reasonsOf(item: RefreshedCollection, why: ReadonlyMap<string, string>): string {
  const reasonOf = (old: string | null) =>
    old === null ? 'they did not show this collection on live' : (why.get(key(item.collection, old)) ?? '');
  const reasons = new Set(Object.values(item.versions).map(([old]) => reasonOf(old)));
  reasons.delete('');
  return reasons.size === 0 ? 'their versions could not be read again as they were' : [...reasons].join('; ');
}

/** One COLLECTION_NEEDS_SYNC warning per refreshed collection; `pages` there is capped, the review has them all. */
export function refreshWarnings(
  refreshed: readonly RefreshedCollection[],
  why: ReadonlyMap<string, string>,
  cdId: CodeReleaseId,
): BlockDefinitionWarning[] {
  return refreshed.map((item) => {
    const { count, listed, named } = listPages(item.pages);
    const versions = Object.values(item.versions);
    return {
      code: 'COLLECTION_NEEDS_SYNC',
      block: item.collection,
      code_release: cdId,
      old_signature: digestOf(versions.map(([old]) => old ?? '').sort()),
      new_signature: digestOf(versions.map(([, now]) => now).sort()),
      page_count: count,
      pages: listed,
      message:
        `What ${count} live page(s) show of collection "${item.collection}" was read under code release ${cdId}, ` +
        `not kept from live: ${reasonsOf(item, why)}. The migration preview read its table under the new code, so ` +
        `their data may have changed (data updated); review them before the release: ${named}.`,
    };
  });
}
