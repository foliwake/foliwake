// What code does to the collections live pages are bound to (structured-content.md §6.8). Code promotion and code
// rollback keep entries as they are: a changed or removed model or collection config is a warning with the pages it
// concerns (COLLECTION_CONFIG_CHANGED), never a refusal. A migration preview rebuilds every page from its own bound
// versions when they can answer under the new rules; the others are rebuilt from their tables read again under the
// new code, and listed (COLLECTION_NEEDS_SYNC) so the reviewer sees that their data may change.
import { digestOf, fieldsMadePrivate } from '@foliwake/tabular-core';

import { readCodeCollections } from '../collections/code-configs.js';
import { type CodeCollection, codeCollection, versionFit, versionsByCollection } from '../collections/rules-fit.js';
import type { PinnedVersions } from '../collections/stored-versions.js';
import { type BlockDefinitionWarning, listPages, type PageListing } from './code-change-warnings.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentEntry } from './records.js';

type CodeCore = Pick<PublisherCore, 'store' | 'readStoredRecord'>;
type BoundEntry = Pick<ContentEntry, 'page_id' | 'metadata'>;

/** The pages bound to versions of one collection that share rules and one answer against the code. */
interface Group {
  name: string;
  /** The rules digest of their versions; `unavailable` when the store no longer has them. */
  signature: string;
  code: CodeCollection | null;
  /** Why the versions cannot answer under the code's rules; null when they can. */
  why: string | null;
  /** Fields public under their rules that the code removes or makes private. */
  madePrivate: string[];
  versions: string[];
  pages: string[];
}

/** Every bound version of `entries` against `code`, grouped by collection, rules and answer. */
async function boundGroups(core: CodeCore, entries: Iterable<BoundEntry>, code: CodeReleaseId): Promise<Group[]> {
  const bound = versionsByCollection(entries);
  if (bound.size === 0) return []; // no bound page: nothing more is read, as before collections
  const site = await readCodeCollections(core.store, code, core.readStoredRecord);
  const groups = new Map<string, Group>();
  for (const [name, versions] of bound) {
    const at = codeCollection(site, name);
    for (const [version, pages] of versions) {
      const fit = await versionFit(core.store, name, version, at);
      const signature = fit.bound === null ? 'unavailable' : digestOf(fit.bound);
      const why = fit.fits ? null : fit.why;
      const key = JSON.stringify([name, signature, why]);
      const madePrivate = fit.bound === null || at === null ? [] : fieldsMadePrivate(fit.bound, at.rules);
      const group = groups.get(key) ?? { name, signature, code: at, why, madePrivate, versions: [], pages: [] };
      group.versions.push(version);
      group.pages.push(...pages);
      groups.set(key, group);
    }
  }
  return [...groups.values()].sort((a, b) => (a.name === b.name ? cmp(a.signature, b.signature) : cmp(a.name, b.name)));
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const short = (signature: string) => signature.slice(0, 19);
const quoted = (names: readonly string[]) => names.map((name) => `"${name}"`).join(', ');

function warning(
  code: BlockDefinitionWarning['code'],
  group: Group,
  cdId: CodeReleaseId,
  message: (pages: PageListing) => string,
): BlockDefinitionWarning {
  const pages = listPages(group.pages);
  return {
    code,
    block: group.name,
    code_release: cdId,
    old_signature: group.signature,
    new_signature: group.code?.digest ?? null,
    page_count: pages.count,
    pages: pages.listed,
    message: message(pages),
  };
}

const CONFIG_MESSAGES = {
  removed: (cdId: CodeReleaseId, group: Group, { count, named }: PageListing) =>
    `Code release ${cdId} has no collection "${group.name}"; ${count} live page(s) that show it keep their HTML, ` +
    `and previewing them again reports their references: ${named}.`,
  changed: (cdId: CodeReleaseId, group: Group, { count, named }: PageListing) =>
    `Code release ${cdId} changes the model or rules of collection "${group.name}" ` +
    `(${short(group.signature)} → ${short(group.code!.digest)}); ${count} live page(s) keep HTML read under the ` +
    `old ones until republished: ${named}.` +
    (group.madePrivate.length === 0
      ? ''
      : ` The fields ${quoted(group.madePrivate)} are not public in it: those pages keep showing their values ` +
        'until they are republished.'),
};

/**
 * Warnings for live entries bound to versions whose rules the code brought live changes, or whose collection it no
 * longer has: one per collection and rules. Entries are kept as they are; nothing is rendered or read.
 */
export async function collectionConfigWarnings(
  core: CodeCore,
  entries: Iterable<BoundEntry>,
  cdId: CodeReleaseId,
): Promise<BlockDefinitionWarning[]> {
  const groups = await boundGroups(core, entries, cdId);
  const changed = groups.filter((group) => group.code === null || group.code.digest !== group.signature);
  return changed.map((group) =>
    group.code === null
      ? warning('COLLECTION_CONFIG_CHANGED', group, cdId, (pages) => CONFIG_MESSAGES.removed(cdId, group, pages))
      : warning('COLLECTION_CONFIG_CHANGED', group, cdId, (pages) => CONFIG_MESSAGES.changed(cdId, group, pages)),
  );
}

const needsSync = (cdId: CodeReleaseId, group: Group, { count, named }: PageListing) =>
  `The versions of collection "${group.name}" that ${count} live page(s) show cannot answer under the rules of ` +
  `code release ${cdId}: ${group.why}. The migration preview rebuilt these pages from the table read again under ` +
  `the new code, so their data may have changed (data updated); review them before the commit: ${named}.`;

/** What a migration preview builds each live page from. */
export interface MigrationPins {
  /** Page ID → its bound versions that can answer under the new code, with that code's mapping. */
  pins: Map<string, PinnedVersions>;
  /** The pages whose versions cannot, per collection (COLLECTION_NEEDS_SYNC). */
  warnings: BlockDefinitionWarning[];
  /** The collections live pages are bound to that the new code no longer has: references to them are errors. */
  removed: string[];
}

/**
 * The versions a migration preview builds live pages from (structured-content.md §6.8): each page's own bound
 * versions when they can answer under the rules of `cdId`; any other collection of the page is read again under that
 * code, and listed. A page is never built from a version that no one previews: these pins are the preview's input.
 */
export async function migrationPins(
  core: CodeCore,
  entries: Iterable<BoundEntry>,
  cdId: CodeReleaseId,
): Promise<MigrationPins> {
  const live = [...entries];
  const groups = await boundGroups(core, live, cdId);
  const fitting = new Map<string, CodeCollection>();
  for (const group of groups.filter(({ why }) => why === null)) {
    for (const version of group.versions) fitting.set(`${group.name}\n${version}`, group.code!);
  }
  const pins = new Map<string, PinnedVersions>();
  for (const { page_id: pageId, metadata } of live) {
    const versions = (metadata as { entities?: { versions: Record<string, string> } }).entities?.versions ?? {};
    const pinned = Object.entries(versions).flatMap(([name, version]) => {
      const at = fitting.get(`${name}\n${version}`);
      return at === undefined ? [] : [[name, { version, mapping: at.mapping }] as const];
    });
    if (pinned.length > 0) pins.set(pageId, Object.fromEntries(pinned));
  }
  const warnings = groups
    .filter((group) => group.why !== null)
    .map((group) => warning('COLLECTION_NEEDS_SYNC', group, cdId, (pages) => needsSync(cdId, group, pages)));
  const removed = [...new Set(groups.filter((group) => group.code === null).map((group) => group.name))];
  return { pins, warnings, removed };
}
