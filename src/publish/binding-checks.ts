// The checks of bound pages before they go live (structured-content.md §6.7, §6.8):
//
// - A binding whose version or uses record the store no longer has refuses the operation
//   (PUBLISH_BINDING_UNAVAILABLE): checked before every live write of a publication and before a migration commit.
// - Until model changes are supported, a code release whose rules differ for a collection that live pages are bound
//   to is refused (PUBLISH_COLLECTION_RULES_CHANGED), on every path that brings code live: code promotion, code
//   rollback and a migration preview. A full rollback restores a pair that was live together and needs no check.
//
// Entries without a binding read nothing more, so a site without collections is unchanged.
import { digestOf, rulesBlob, rulesFit } from '@foliwake/tabular-core';

import { bindingsOf, boundPages } from '../bindings/records.js';
import { readUses } from '../bindings/store.js';
import { readCodeCollections } from '../collections/code-configs.js';
import { missingVersions } from '../collections/entity-objects.js';
import { readVersionRecord } from '../collections/version-store.js';
import type { Store } from '../store/types.js';
import { PublishError } from './errors.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentEntry } from './records.js';

type BoundEntry = Pick<ContentEntry, 'page_id' | 'metadata'>;

/** The pages to name in a message: at most ten, and how many more. */
function named(pages: readonly string[]): string {
  const listed = pages.slice(0, 10).join(', ');
  return pages.length > 10 ? `${listed} and ${pages.length - 10} more` : listed;
}

/** Why one bound entry cannot go live now, or null: a bound version or its uses record is gone. */
async function unavailable(store: Pick<Store, 'get'>, entry: BoundEntry): Promise<string | null> {
  const binding = bindingsOf(entry.metadata).entities;
  if (binding === undefined) return null;
  const missing = await missingVersions(store, binding.versions);
  if (missing.length > 0) return `the version of ${missing.map((name) => `"${name}"`).join(', ')} it shows`;
  return (await readUses(store, 'entities', binding.uses)) === null ? 'the record of what it shows' : null;
}

/** Refuses entries whose bound objects the store no longer has (PUBLISH_BINDING_UNAVAILABLE). */
export async function refuseUnavailableBindings(store: Pick<Store, 'get'>, entries: Iterable<BoundEntry>) {
  const problems: string[] = [];
  for (const entry of entries) {
    const why = await unavailable(store, entry);
    if (why !== null) problems.push(`"${entry.page_id}" (${why} is no longer stored)`);
  }
  if (problems.length === 0) return;
  throw new PublishError(
    'PUBLISH_BINDING_UNAVAILABLE',
    `These pages show entities that can no longer be read: ${named(problems)}. Preview them again, review them, ` +
      'then publish. Nothing was published.',
  );
}

/** Collection → version → the bound pages, for every entity binding among `entries`. */
function boundVersions(entries: Iterable<BoundEntry>): Map<string, Map<string, string[]>> {
  const byCollection = new Map<string, Map<string, string[]>>();
  for (const entry of entries) {
    const versions = bindingsOf(entry.metadata).entities?.versions ?? {};
    for (const [name, version] of Object.entries(versions)) {
      if (!byCollection.has(name)) byCollection.set(name, new Map());
      const pages = byCollection.get(name)!;
      pages.set(version, [...(pages.get(version) ?? []), entry.page_id]);
    }
  }
  return byCollection;
}

type CodeCore = Pick<PublisherCore, 'store' | 'readStoredRecord'>;

/** The collections whose bound versions do not fit the rules of `code`, each with the pages bound to them. */
async function changedRules(core: CodeCore, entries: readonly BoundEntry[], code: CodeReleaseId) {
  const site = await readCodeCollections(core.store, code, core.readStoredRecord);
  const changed: Array<{ name: string; pages: string[] }> = [];
  for (const [name, versions] of boundVersions(entries)) {
    const collection = site?.collections.get(name);
    const rules = collection && digestOf(rulesBlob(site!.models.get(collection.model)!, collection));
    const pages: string[] = [];
    for (const [version, bound] of versions) {
      const record = (await readVersionRecord(core.store, version)) as { rules?: `sha256:${string}` } | null;
      const fits = rules !== undefined && record?.rules !== undefined && rulesFit(record.rules, rules);
      if (!fits) pages.push(...bound);
    }
    if (pages.length > 0) changed.push({ name, pages: [...new Set(pages)].sort() });
  }
  return changed;
}

/**
 * Refuses code whose models or collections change the rules of a collection that `entries` (the live pages) are bound
 * to, or that no longer has it (PUBLISH_COLLECTION_RULES_CHANGED). Mapping changes are not rules: they pass.
 */
export async function refuseChangedRules(core: CodeCore, entries: Iterable<BoundEntry>, code: CodeReleaseId) {
  const bound = [...entries].filter((entry) => boundPages([entry]).length > 0);
  if (bound.length === 0) return;
  const changed = await changedRules(core, bound, code);
  if (changed.length === 0) return;
  const what = changed.map(({ name, pages }) => `"${name}" (live pages ${named(pages)})`).join('; ');
  throw new PublishError(
    'PUBLISH_COLLECTION_RULES_CHANGED',
    `Code release ${code} changes the model or rules of collections that live pages show, or removes them: ${what}. ` +
      'Live pages would keep values read under other rules. This version of Foliwake cannot bring such code live; ' +
      'keep the models and the row rules as they are, or remove the references from those pages and publish them ' +
      'first. Live is unchanged.',
  );
}

/**
 * A content publication that rebases onto other live code than it prepared its pages with: their bindings must fit
 * the rules of that code too, else values its rules exclude would go live (PUBLISH_COLLECTION_RULES_CHANGED). Null
 * when they fit; nothing is read when the code is the same or no page is bound.
 */
export async function preparedRulesRefusal(
  core: CodeCore,
  entries: Iterable<BoundEntry>,
  prepared: CodeReleaseId,
  target: CodeReleaseId,
): Promise<PublishError | null> {
  const bound = [...entries].filter((entry) => boundPages([entry]).length > 0);
  if (prepared === target || bound.length === 0) return null;
  const changed = await changedRules(core, bound, target);
  if (changed.length === 0) return null;
  const what = changed.map(({ name, pages }) => `"${name}" (pages ${named(pages)})`).join('; ');
  return new PublishError(
    'PUBLISH_COLLECTION_RULES_CHANGED',
    `Live code changed to ${target} while these pages were prepared with code ${prepared}, and it reads these ` +
      `collections under other rules: ${what}. Nothing was published; publish the pages again.`,
  );
}
