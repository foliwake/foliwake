// The pre-render check of a reviewed publication, entity domain (structured-content.md §6.7, step 1). Before a page
// is built from the versions its reviewed entry names, each of them is checked against the code the page is compiled
// with now: its rules fit (equal, until model changes are supported), and the mapping pinned in the preview evidence
// of that page and collection equals that code's mapping. It is that one mapping, not any derivation the version
// ever had: a version can be derived again under another mapping from other cells. A page without evidence, or
// failing either check, is refused; a version the store no longer has makes the binding unavailable.
import { type CollectionSite, digestOf, type Digest, mappingBlob, rulesBlob, rulesFit } from '@foliwake/tabular-core';

import type { PageEvidence } from '../bindings/evidence.js';
import type { Store } from '../store/types.js';
import type { PinnedVersions } from './stored-versions.js';
import { readVersionRecord } from './version-store.js';

/** A reviewed entry, as far as its entity binding goes. */
export interface ReviewedEntry {
  page_id: string;
  metadata: { entities?: { versions: Record<string, string> } };
}

/** Why a reviewed page cannot be built as reviewed: it was reviewed under other rules, or its version is gone. */
export interface ReviewProblem {
  page: string;
  code: 'PUBLISH_PREVIEW_CHANGED' | 'PUBLISH_BINDING_UNAVAILABLE';
  why: string;
}

interface Checked {
  /** Page ID → what it is built from. Pages without an entity binding are not listed. */
  pinned: Map<string, PinnedVersions>;
  problems: ReviewProblem[];
}

type EntityEvidence = NonNullable<PageEvidence['entities']>;

/** The compiling code's rules and mapping digests of one collection; null when it has no such collection. */
function compilingDigests(site: CollectionSite | null, name: string): { rules: Digest; mapping: Digest } | null {
  const collection = site?.collections.get(name);
  if (collection === undefined) return null;
  const model = site!.models.get(collection.model)!;
  return { rules: digestOf(rulesBlob(model, collection)), mapping: digestOf(mappingBlob(model, collection)) };
}

/** The evidence of a page when it names exactly the versions its entry is bound to; else null. */
function fittingEvidence(versions: Record<string, string>, evidence: PageEvidence | undefined): EntityEvidence | null {
  const named = evidence?.entities;
  if (named === undefined) return null;
  const names = Object.keys(versions);
  if (names.length !== Object.keys(named).length) return null;
  return names.every((name) => named[name]?.version === versions[name]) ? named : null;
}

/** Why one bound collection of a page cannot be built as reviewed, or null. */
async function collectionProblem(
  store: Pick<Store, 'get'>,
  site: CollectionSite | null,
  name: string,
  reviewed: { version: string; mapping: string },
): Promise<Omit<ReviewProblem, 'page'> | null> {
  const changed = (why: string) => ({ code: 'PUBLISH_PREVIEW_CHANGED' as const, why });
  const compiling = compilingDigests(site, name);
  if (compiling === null) return changed(`the code that goes live has no collection "${name}"`);
  const record = (await readVersionRecord(store, reviewed.version)) as { rules?: Digest } | null;
  if (record === null) {
    return { code: 'PUBLISH_BINDING_UNAVAILABLE', why: `the version of "${name}" it shows is no longer stored` };
  }
  if (record.rules === undefined || !rulesFit(record.rules, compiling.rules)) {
    return changed(
      `the model or rules of "${name}" in the code that goes live differ from those it was previewed with`,
    );
  }
  if (reviewed.mapping !== compiling.mapping) {
    return changed(`the columns of "${name}" are mapped otherwise in the code that goes live`);
  }
  return null;
}

/** The pre-render check of one bound page: what it is built from, or why it cannot be. */
async function checkPage(
  store: Pick<Store, 'get'>,
  site: CollectionSite | null,
  entry: ReviewedEntry,
  evidence: PageEvidence | undefined,
): Promise<{ pinned: PinnedVersions } | { problem: ReviewProblem }> {
  const page = entry.page_id;
  const versions = entry.metadata.entities!.versions;
  const named = fittingEvidence(versions, evidence);
  if (named === null) {
    const why = 'the preview recorded no evidence of the rules it was checked under';
    return { problem: { page, code: 'PUBLISH_PREVIEW_CHANGED', why } };
  }
  for (const name of Object.keys(versions).sort()) {
    const problem = await collectionProblem(store, site, name, named[name]!);
    if (problem !== null) return { problem: { page, ...problem } };
  }
  const pin = (name: string) => [name, { version: versions[name]!, mapping: named[name]!.mapping as Digest }];
  return { pinned: Object.fromEntries(Object.keys(versions).map(pin)) as PinnedVersions };
}

/**
 * The reviewed entries with an entity binding, checked against the compiling code's collections (`site`, null when it
 * has none) before anything is rendered. `evidence`: the reviewed preview's evidence by page.
 */
export async function checkReviewedEntities(
  store: Pick<Store, 'get'>,
  site: CollectionSite | null,
  entries: Iterable<ReviewedEntry>,
  evidence: Readonly<Record<string, PageEvidence>>,
): Promise<Checked> {
  const checked: Checked = { pinned: new Map(), problems: [] };
  for (const entry of entries) {
    if (entry.metadata.entities === undefined) continue;
    const own = Object.hasOwn(evidence, entry.page_id) ? evidence[entry.page_id] : undefined;
    const result = await checkPage(store, site, entry, own);
    if ('problem' in result) checked.problems.push(result.problem);
    else checked.pinned.set(entry.page_id, result.pinned);
  }
  return checked;
}
