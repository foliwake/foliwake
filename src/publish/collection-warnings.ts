// What code does to the collections live pages are bound to (structured-content.md §6.8). Code promotion and code
// rollback keep entries as they are: changed rules, a changed mapping or a removed collection is a warning with the
// pages it concerns (COLLECTION_CONFIG_CHANGED), never a refusal. The groups of bound versions here also serve the
// migration preview (migration-data.ts).
import { digestOf, fieldsMadePrivate } from '@foliwake/tabular-core';

import { readCodeCollections } from '../collections/code-configs.js';
import { type CodeCollection, codeCollection, versionFit, versionsByCollection } from '../collections/rules-fit.js';
import { type BlockDefinitionWarning, listPages, type PageListing } from './code-change-warnings.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentEntry } from './records.js';

type CodeCore = Pick<PublisherCore, 'store' | 'readStoredRecord'>;
type BoundEntry = Pick<ContentEntry, 'page_id' | 'metadata'>;

/** The pages bound to versions of one collection that share rules and one answer against the code. */
export interface Group {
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
export async function boundGroups(
  core: CodeCore,
  entries: Iterable<BoundEntry>,
  code: CodeReleaseId,
): Promise<Group[]> {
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
  outgoing: CodeReleaseId,
  cdId: CodeReleaseId,
): Promise<BlockDefinitionWarning[]> {
  const live = [...entries];
  const groups = await boundGroups(core, live, cdId);
  const changed = groups.filter((group) => group.code === null || group.code.digest !== group.signature);
  const rules = changed.map((group) =>
    group.code === null
      ? warning('COLLECTION_CONFIG_CHANGED', group, cdId, (pages) => CONFIG_MESSAGES.removed(cdId, group, pages))
      : warning('COLLECTION_CONFIG_CHANGED', group, cdId, (pages) => CONFIG_MESSAGES.changed(cdId, group, pages)),
  );
  return [...rules, ...(await mappingWarnings(core, live, outgoing, cdId))];
}

/** The pages bound to each collection, whatever version. */
function pagesByCollection(entries: Iterable<BoundEntry>): Map<string, string[]> {
  const byCollection = new Map<string, string[]>();
  for (const [name, versions] of versionsByCollection(entries)) byCollection.set(name, [...versions.values()].flat());
  return byCollection;
}

const mappingChanged = (cdId: CodeReleaseId, name: string, { count, named }: PageListing) =>
  `Code release ${cdId} reads collection "${name}" from other columns or another table; ${count} live page(s) ` +
  `keep the values they were published with, and a preview reads the new ones: ${named}.`;

/**
 * A warning for each collection live pages are bound to whose mapping (`from`, `fields`) the incoming code changes,
 * compared with the outgoing code's, whatever the rules do. Nothing is read when no live page is bound.
 */
async function mappingWarnings(
  core: CodeCore,
  entries: readonly BoundEntry[],
  outgoing: CodeReleaseId,
  cdId: CodeReleaseId,
): Promise<BlockDefinitionWarning[]> {
  const bound = pagesByCollection(entries);
  if (bound.size === 0 || outgoing === cdId) return [];
  const before = await readCodeCollections(core.store, outgoing, core.readStoredRecord);
  const after = await readCodeCollections(core.store, cdId, core.readStoredRecord);
  const warnings: BlockDefinitionWarning[] = [];
  for (const [name, pages] of [...bound].sort(([a], [b]) => cmp(a, b))) {
    const was = codeCollection(before, name);
    const now = codeCollection(after, name);
    if (was === null || now === null || was.mapping === now.mapping) continue;
    const group: Group = { name, signature: was.mapping, code: now, why: null, madePrivate: [], versions: [], pages };
    const listed = warning('COLLECTION_CONFIG_CHANGED', group, cdId, (p) => mappingChanged(cdId, name, p));
    warnings.push({ ...listed, new_signature: now.mapping });
  }
  return warnings;
}
