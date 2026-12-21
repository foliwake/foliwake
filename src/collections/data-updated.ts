// "Data updated" (structured-content.md §6.6): whether what a page shows from collections differs from the current
// versions, found by direct comparison of the page's own binding. Each use of its uses record is looked up again in
// the version derived now and its `took` computed again; a use whose entity is gone, or whose `took` differs, marks
// the page. Nothing is rendered, and no index of uses across pages is needed (that index comes later).
// The result names the references as the page wrote them, never another key: child rows are not reported.
import {
  digestOf,
  displayFields,
  type EntityRow,
  type EntityUse,
  type ModelField,
  usesOfEntity,
} from '@foliwake/tabular-core';
import { SHELL_LANG } from '@foliwake/release-formats/constants';

import { readUses } from '../bindings/store.js';
import type { Store } from '../store/types.js';
import { entityAt } from './entity-rows.js';
import type { BoundCollection, PageEntities } from './page-entities.js';
import { codePicturePath } from './site-code.js';

/** The page's references whose entity changed, was removed, or whose collection cannot be read now. */
export interface DataUpdate {
  updated: boolean;
  changed: string[];
  removed: string[];
  unavailable: string[];
}

type Verdict = 'same' | 'changed' | 'removed' | 'unavailable';

function derivedOf(entities: PageEntities, name: string): BoundCollection | null {
  const item = entities.collections.get(name);
  return item?.kind === 'derived' ? item : null;
}

class TargetGone extends Error {}

/** The digests of the code pictures among `fields` of one entity now; a picture gone makes the use differ. */
function picturesNow(entities: PageEntities, bound: BoundCollection, row: EntityRow, fields: readonly string[]) {
  const digests: Record<string, `sha256:${string}`> = {};
  for (const field of bound.model.fields.filter((f) => f.type === 'file' && fields.includes(f.name))) {
    const value = Object.hasOwn(row, field.name) ? row[field.name] : null;
    if (typeof value !== 'string') continue;
    const digest = field.file?.fromCode ? entities.pictures?.digest(codePicturePath(bound.name, value)) : null;
    if (digest === null || digest === undefined) throw new TargetGone();
    digests[field.name] = digest;
  }
  return digests;
}

/** Finds a `ref` target in the current versions, in the scope its child row recorded; a missing one differs. */
function targetIn(entities: PageEntities, scopes: ReadonlyMap<string, string>) {
  return (field: ModelField, key: string) => {
    const target = derivedOf(entities, field.collection!);
    const scope = scopes.get(field.name) ?? '';
    const row = target === null ? null : entityAt(target.entities, scope, key);
    if (target === null || row === null) throw new TargetGone();
    const files = picturesNow(entities, target, row, displayFields(target.model.display!));
    return { collection: target.name, scope, model: target.model, row, files };
  };
}

/** A parent use and its child rows, in record order: one per `ref` field it rendered with a value. */
interface ParentUse {
  use: EntityUse;
  children: EntityUse[];
}

function parentsOf(uses: readonly EntityUse[]): ParentUse[] {
  const parents: ParentUse[] = [];
  for (const use of uses) {
    if (use.via === undefined) parents.push({ use, children: [] });
    else parents[parents.length - 1]?.children.push(use);
  }
  return parents;
}

/** The scope each child row resolved its target in, by the `ref` field it came through. */
function scopesOf(parent: ParentUse): Map<string, string> {
  return new Map(parent.children.map((child) => [child.via!, child.scope]));
}

/**
 * The uses of the parent's entity computed again now, child rows included: their targets' identities and `took`.
 * Null when a target or a picture is gone.
 */
function usesNow(bound: BoundCollection, row: EntityRow, parent: ParentUse, entities: PageEntities, language: string) {
  const { use } = parent;
  const target = targetIn(entities, scopesOf(parent));
  const options = { language, defaultLanguage: entities.defaultLanguage };
  const key = use.as.slice(use.as.indexOf(':') + 1);
  try {
    const files = picturesNow(entities, bound, row, use.fields);
    const occurrence = { occ: use.occ, collection: bound.name, scope: use.scope, model: bound.model, options, target };
    return usesOfEntity({ ...occurrence, fields: use.fields, key, row, files });
  } catch (error) {
    if (error instanceof TargetGone) return null;
    throw error;
  }
}

/** Equal uses: the same identities, fields and `took`, child rows included, in the same order. */
function sameUses(now: readonly EntityUse[] | null, recorded: ParentUse): boolean {
  return now !== null && digestOf(now) === digestOf([recorded.use, ...recorded.children]);
}

/** Every recorded field is a public field of the current model: only those can be projected again (§6.8). */
function publicNow(bound: BoundCollection, fields: readonly string[]): boolean {
  return fields.every((name) => bound.model.fields.some((field) => field.name === name && field.public));
}

/**
 * A recorded `ref` whose target's current display shows a `ref` itself: a reference is shown one level deep, so the
 * use cannot be replayed under the current code, and what the page would show differs (§6.8).
 */
function nestedRef(entities: PageEntities, bound: BoundCollection, fields: readonly string[]): boolean {
  return bound.model.fields.some((field) => {
    if (field.type !== 'ref' || !fields.includes(field.name)) return false;
    const target = derivedOf(entities, field.collection!);
    const shown = target?.model.display ? displayFields(target.model.display) : [];
    return target !== null && target.model.fields.some((f) => f.type === 'ref' && shown.includes(f.name));
  });
}

function verdictOf(parent: ParentUse, entities: PageEntities, language: string): Verdict {
  const { use } = parent;
  const colon = use.as.indexOf(':');
  const bound = derivedOf(entities, use.as.slice(0, colon));
  if (bound === null) return 'unavailable';
  const key = use.as.slice(colon + 1);
  if (key === '*') return 'unavailable'; // whole collections come with block fields
  const row = entityAt(bound.entities, use.scope, key);
  if (row === null) return 'removed';
  if (!publicNow(bound, use.fields)) return 'changed'; // the code removed a field it showed, or made it private
  if (nestedRef(entities, bound, use.fields)) return 'changed'; // a target that now shows a `ref` of its own
  return sameUses(usesNow(bound, row, parent, entities, language), parent) ? 'same' : 'changed';
}

/** Compares a page's uses with the current versions. `language`: the page's language. */
export function dataUpdated(uses: readonly EntityUse[], entities: PageEntities, language: string): DataUpdate {
  const update: DataUpdate = { updated: false, changed: [], removed: [], unavailable: [] };
  // A parent with its child rows: a retargeted, changed or removed target, or a changed picture of one, marks the
  // reference the page wrote. A child row's key comes from a stored entity and is never reported.
  for (const parent of parentsOf(uses)) {
    const verdict = verdictOf(parent, entities, language);
    const { as } = parent.use;
    if (verdict !== 'same' && !update[verdict].includes(as)) update[verdict].push(as);
  }
  update.updated = update.changed.length + update.removed.length + update.unavailable.length > 0;
  return update;
}

/** An entry as far as its entity binding goes. */
interface BoundEntry {
  metadata: { lang?: string; entities?: { versions: Record<string, string>; uses: string } };
}

/** "Data updated" of one entry from its own binding; null for an entry without one or whose record is gone. */
export async function pageDataUpdated(
  store: Pick<Store, 'get'>,
  entry: BoundEntry,
  entities: PageEntities,
): Promise<DataUpdate | null> {
  const binding = entry.metadata.entities;
  if (binding === undefined) return null;
  const bytes = await readUses(store, 'entities', binding.uses as `sha256:${string}`);
  if (bytes === null) return null;
  const record = JSON.parse(Buffer.from(bytes).toString('utf8')) as { uses: EntityUse[] };
  return dataUpdated(record.uses, entities, entry.metadata.lang ?? SHELL_LANG);
}
