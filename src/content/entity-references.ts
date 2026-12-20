// References to entities in running text (structured-content.md §6.0): `` `events:qld-1859` `` and
// `[text](events:qld-1859)` where `events` is a collection of the compiling code. The second provider of the one
// resolver (reference-resolve.ts), beside the reference tables of `references/`, with the same HTML. A reference
// shows the model's `display` through `project`, and each one is a use of the page's binding: its occurrence id,
// the fields it rendered and `took`, the digest of exactly what it rendered.
//
// Problems name the reference as the author wrote it on this page, never another key: there is no "Did you mean".
import { SHELL_LANG } from '@foliwake/release-formats/constants';
import { type EntityRow, type EntityUse, KEY, type Model, project, usesOfEntity } from '@foliwake/tabular-core';
import { displayFields } from '@foliwake/tabular-core';

import { entityAt } from '../collections/entity-rows.js';
import type { BoundCollection, PageEntities } from '../collections/page-entities.js';
import type { ReferenceData } from './reference-resolve.js';

/** What a page took from collections: its uses in page order, and per collection its version, mapping and rules. */
export interface PageEntityUse {
  uses: EntityUse[];
  versions: Record<string, string>;
  mappings: Record<string, string>;
  rules: Record<string, string>;
}

/** One problem of an entity reference, reported at the reference. */
export interface EntityProblem {
  code: string;
  message: string;
  fix: string | null;
}

/** The entity references of one page, as they are resolved in document order. */
export interface EntityResolution {
  entities: PageEntities;
  fields: Readonly<Record<string, unknown>> | undefined;
  lang: string;
  nextOcc: () => string;
  uses: EntityUse[];
  bound: Map<string, BoundCollection>;
}

/** A reference to an entity as the page writes it. */
export interface WrittenEntity {
  collection: string;
  key: string;
  form: 'code' | 'link';
  insideLink: boolean;
}

export type EntityOutcome =
  { data: ReferenceData; problem: EntityProblem | null } | { data: null; problem: EntityProblem };

const KEY_RULE = 'a key is 1 to 64 of A-Z, a-z, 0-9, ".", "_" and "-", starting with a letter or a digit';

/** True when `name` is a collection the page may reference. */
export function isEntityCollection(entities: PageEntities | null | undefined, name: string): boolean {
  return entities?.collections.has(name) === true;
}

function unknown(written: WrittenEntity, ref: string | null): ReferenceData {
  return { render: 'unknown', kind: written.collection, ref, form: written.form };
}

function failed(written: WrittenEntity, ref: string | null, problem: EntityProblem): EntityOutcome {
  return { data: unknown(written, ref), problem };
}

/** The scope a page picks for a scoped collection (its page field), "" without a scope; null when it picks none. */
function scopeOfPage(bound: BoundCollection, fields: EntityResolution['fields']): string | null {
  const scope = bound.collection.scope;
  if (scope === null) return '';
  const value = fields?.[scope.page];
  return typeof value === 'string' && value !== '' ? value : null;
}

/** A term display: its texts and link from the projected values. */
function termData(model: Model, row: EntityRow, state: EntityResolution, written: WrittenEntity, ref: string) {
  const display = model.display!;
  if (display.kind !== 'term') throw new Error('termData: not a term display');
  const options = { language: state.lang, defaultLanguage: state.entities.defaultLanguage };
  const values = project(model, row, displayFields(display), options);
  const text = (name: string | null) => (name === null || values[name] == null ? null : String(values[name]));
  const href = display.href === null || written.insideLink ? null : text(display.href);
  const label = written.form === 'link' ? null : (text(display.label) ?? written.key);
  return { render: 'term' as const, kind: written.collection, ref, text: label, title: text(display.title), href };
}

function recordUses(state: EntityResolution, bound: BoundCollection, scope: string, key: string, row: EntityRow) {
  const options = { language: state.lang, defaultLanguage: state.entities.defaultLanguage };
  const target = () => {
    throw new Error('a display names no ref field');
  };
  const fields = displayFields(bound.model.display!);
  const { name: collection, model } = bound;
  const occurrence = { occ: state.nextOcc(), collection, scope, model, fields, options, target, key, row };
  state.uses.push(...usesOfEntity(occurrence));
  state.bound.set(collection, bound);
}

/** Why an entity of this collection cannot be shown in text, or null. */
function displayProblem(bound: BoundCollection, ref: string): EntityProblem | null {
  const display = bound.model.display;
  if (display !== null && display.kind === 'term') return null;
  const why = display === null ? 'its model has no "display"' : 'pictures of entities are not shown yet';
  const fix = 'Give the model a "display" with a "label", or reference another collection.';
  return { code: 'ENTITY_DISPLAY_UNSUPPORTED', message: `\`${ref}\` cannot be shown in text: ${why}.`, fix };
}

/** Resolves one reference to an entity; its use joins the page's uses. */
export function resolveEntity(state: EntityResolution, written: WrittenEntity): EntityOutcome {
  const ref = `${written.collection}:${written.key}`;
  const item = state.entities.collections.get(written.collection)!;
  if (item.kind === 'unresolved') return { data: unknown(written, ref), problem: null };
  if (item.kind === 'unavailable') {
    const message = `\`${ref}\` reads the collection "${item.name}", which cannot be read now: ${item.message}`;
    return failed(written, ref, {
      code: item.code,
      message,
      fix: 'Fix its table, sync the source, and preview again.',
    });
  }
  if (!KEY.test(written.key)) {
    const problem = {
      code: 'REFERENCE_VALUE_INVALID',
      message: `\`${ref}\` is not a reference: ${KEY_RULE}.`,
      fix: null,
    };
    return written.form === 'link' ? failed(written, null, problem) : { data: null, problem };
  }
  const display = displayProblem(item, ref);
  if (display !== null) return failed(written, ref, display);
  const scope = scopeOfPage(item, state.fields);
  if (scope === null) {
    const page = item.collection.scope!.page;
    const message = `\`${ref}\` needs the page field "${page}": the collection "${item.name}" is chosen by it.`;
    return failed(written, ref, { code: 'ENTITY_SCOPE_MISSING', message, fix: `Add "${page}" to the front matter.` });
  }
  const row = entityAt(item.entities, scope, written.key);
  if (row === null) {
    const message = `\`${ref}\`: the collection "${item.name}" has no entity with this key.`;
    const fix = 'Check the reference against the table: keys are case-sensitive.';
    return failed(written, ref, { code: 'ENTITY_UNKNOWN', message, fix });
  }
  recordUses(state, item, scope, written.key, row);
  return { data: termData(item.model, row, state, written, ref), problem: null };
}

/** What the page took, or null when it took nothing (its entry then has no binding). */
export function pageEntityUse(state: EntityResolution): PageEntityUse | null {
  if (state.uses.length === 0) return null;
  const names = [...state.bound.keys()].sort();
  const pick = (of: (bound: BoundCollection) => string) =>
    Object.fromEntries(names.map((name) => [name, of(state.bound.get(name)!)]));
  return {
    uses: state.uses,
    versions: pick((bound) => bound.derived.version.id),
    mappings: pick((bound) => bound.derived.mapping),
    rules: pick((bound) => (bound.derived.version.record as { rules: string }).rules),
  };
}

/** A new resolution of a page's entity references. */
export function entityResolution(
  entities: PageEntities,
  page: { fields?: Readonly<Record<string, unknown>> | undefined; lang: string | null },
  nextOcc: () => string,
): EntityResolution {
  return { entities, fields: page.fields, lang: page.lang ?? SHELL_LANG, nextOcc, uses: [], bound: new Map() };
}
