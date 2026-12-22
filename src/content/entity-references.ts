// References to entities in running text (structured-content.md §6.0): `` `events:qld-1859` `` and
// `[text](events:qld-1859)` where `events` is a collection of the compiling code. The second provider of the one
// resolver (reference-resolve.ts), beside the reference tables of `references/`, with the same HTML. A reference
// shows the model's `display` through `project` (entity-display.ts), and each one is a use of the page's binding:
// its occurrence id, the fields it rendered and `took`, the digest of exactly what it rendered. A `ref` field it shows
// is a use of its own (a child row), found in the target collection's version in the page's scope for it.
//
// Problems name the reference as the author wrote it on this page, never another key: there is no "Did you mean".
import { SHELL_LANG } from '@foliwake/release-formats/constants';
import {
  displayFields,
  type EntityRow,
  type EntityUse,
  type FileDigests,
  KEY,
  type ModelField,
  project,
  type RefTarget,
  usesOfEntity,
} from '@foliwake/tabular-core';

import { entityAt } from '../collections/entity-rows.js';
import type { BoundCollection, PageEntities, UnavailableCollection } from '../collections/page-entities.js';
import { codePicturePath } from '../collections/site-code.js';
import {
  IMAGE_SIDE,
  imageData,
  pictureSideFits,
  type Shown,
  shownFields,
  termData,
  termHref,
} from './entity-display.js';
import type { ReferenceData } from './reference-resolve.js';

export { shownFields } from './entity-display.js';

/** What a page took from collections: its uses in page order, and per collection its version, mapping and rules. */
export interface PageEntityUse {
  uses: EntityUse[];
  versions: Record<string, string>;
  mappings: Record<string, string>;
  rules: Record<string, string>;
  /** Release paths of the code pictures the page shows (`collections/<name>/…`), sorted; absent: none. */
  pictures?: string[];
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
  uses: EntityUse[];
  bound: Map<string, BoundCollection>;
  /** Release paths of the code pictures shown. */
  pictures: Set<string>;
}

/** A reference to an entity as the page writes it. */
export interface WrittenEntity {
  collection: string;
  key: string;
  form: 'code' | 'link';
  insideLink: boolean;
  /** Its occurrence id, from source order (source-occurrences.ts). */
  occ: string;
  /** The plain text of the link form (the alt text of a picture); "" for the code form. */
  linkText?: string;
}

export type EntityOutcome =
  { data: ReferenceData; problem: EntityProblem | null } | { data: null; problem: EntityProblem };

const KEY_RULE = 'a key is 1 to 64 of A-Z, a-z, 0-9, ".", "_" and "-", starting with a letter or a digit';
const FIX_TABLE = 'Fix the table, sync the source, and preview again.';

/** A reference that cannot be shown: its problem, thrown from inside projection and given back as an outcome. */
class Refused extends Error {
  constructor(readonly problem: EntityProblem) {
    super(problem.message);
  }
}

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

function scopeMissing(bound: BoundCollection, ref: string): EntityProblem {
  const page = bound.collection.scope!.page;
  const message = `\`${ref}\` needs the page field "${page}": the collection "${bound.name}" is chosen by it.`;
  return { code: 'ENTITY_SCOPE_MISSING', message, fix: `Add "${page}" to the front matter.` };
}

/**
 * A collection that cannot be read now. A credential found in its table (P6) is reported without the reference as
 * written, which may hold that very value as its key: the source, path, row and field, and the position.
 */
function unavailableProblem(ref: string, item: UnavailableCollection, through = ''): EntityProblem {
  const fix =
    item.code === 'COLLECTION_REMOVED'
      ? 'Remove the reference, or bring the collection back in the site code, and preview again.'
      : 'Fix its table, sync the source, and preview again.';
  if (item.code === 'COLLECTION_SECRET') {
    const message = `A reference to the collection "${item.name}" cannot be shown: ${item.message}.`;
    return { code: item.code, message, fix };
  }
  const message = `\`${ref}\`${through} reads the collection "${item.name}", which cannot be read now: ${item.message}`;
  return { code: item.code, message, fix };
}

/** One reference being resolved: the page's resolution, what it writes, and what it touched so far. */
interface Reading {
  state: EntityResolution;
  ref: string;
  bound: Map<string, BoundCollection>;
  pictures: Set<string>;
}

/**
 * The digests of the code pictures among `fields` of one entity. A picture beside a table is not shown in this
 * version, and a picture the code does not hold is an error; neither message repeats the value (P7).
 */
function picturesOf(reading: Reading, bound: BoundCollection, row: EntityRow, fields: readonly string[]): FileDigests {
  const digests: Record<string, `sha256:${string}`> = {};
  for (const field of bound.model.fields.filter((f) => f.type === 'file' && fields.includes(f.name))) {
    const value = Object.hasOwn(row, field.name) ? row[field.name] : null;
    if (typeof value !== 'string') continue;
    const what = `\`${reading.ref}\` shows the file of the field "${field.name}" of "${bound.name}"`;
    if (field.file?.fromCode !== true) {
      const message = `${what}, and only pictures shipped with the site code are shown yet.`;
      const fix = `Put the picture under collections/${bound.name}/ and give the field "from": "code".`;
      throw new Refused({ code: 'ENTITY_FILE_UNSUPPORTED', message, fix });
    }
    const releasePath = codePicturePath(bound.name, value);
    const digest = reading.state.entities.pictures?.digest(releasePath) ?? null;
    if (digest === null) {
      const message = `${what}, which is not a picture of the site code under collections/${bound.name}/.`;
      throw new Refused({ code: 'ENTITY_FILE_MISSING', message, fix: FIX_TABLE });
    }
    digests[field.name] = digest;
    reading.pictures.add(releasePath);
  }
  return digests;
}

/** The entity a `ref` value points at, in its collection's version and the page's scope for that collection. */
function findTarget(reading: Reading, field: ModelField, key: string): RefTarget {
  const { state, ref } = reading;
  const through = ` (its field "${field.name}")`;
  const item = state.entities.collections.get(field.collection!);
  if (item === undefined || item.kind === 'unresolved') throw new Error(`entity: ${field.collection} is not bound`);
  if (item.kind === 'unavailable') throw new Refused(unavailableProblem(ref, item, through));
  const scope = scopeOfPage(item, state.fields);
  if (scope === null) throw new Refused(scopeMissing(item, ref));
  const row = entityAt(item.entities, scope, key);
  if (row === null) {
    const message = `\`${ref}\`: its field "${field.name}" points at an entity the collection "${item.name}" lacks.`;
    throw new Refused({ code: 'ENTITY_UNKNOWN', message, fix: FIX_TABLE });
  }
  const files = picturesOf(reading, item, row, displayFields(item.model.display!));
  reading.bound.set(item.name, item);
  return { collection: item.name, scope, model: item.model, row, files };
}

/** The resolver of `ref` values of one reference: each target found once, and kept for the texts it shows. */
function targetsOf(reading: Reading) {
  const targets = new Map<string, RefTarget>();
  const target = (field: ModelField, key: string): RefTarget => {
    if (!targets.has(field.name)) targets.set(field.name, findTarget(reading, field, key));
    return targets.get(field.name)!;
  };
  return { targets, target };
}

/** What one entity shows, its uses (with their child rows) and its data; throws Refused. */
function shownEntity(reading: Reading, bound: BoundCollection, written: WrittenEntity, scope: string, row: EntityRow) {
  const { state } = reading;
  const fields = shownFields(bound.model.display!, written);
  const files = picturesOf(reading, bound, row, fields);
  const { targets, target } = targetsOf(reading);
  const options = { language: state.lang, defaultLanguage: state.entities.defaultLanguage, target };
  const shown: Shown = { model: bound.model, values: project(bound.model, row, fields, options), targets };
  const { name: collection, model } = bound;
  const occurrence = { occ: written.occ, collection, scope, model, fields, options, target, key: written.key, row };
  const uses = usesOfEntity({ ...occurrence, files });
  reading.bound.set(collection, bound);
  return { shown, uses };
}

/** The release path of the picture a picture display shows; an entity without one shows nothing and is refused. */
function picturePath(reading: Reading, written: WrittenEntity, shown: Shown, image: string): string {
  const value = shown.values[image];
  if (typeof value === 'string') return codePicturePath(written.collection, value);
  const message = `\`${reading.ref}\` shows a picture, and its field "${image}" holds none.`;
  throw new Refused({ code: 'ENTITY_FILE_MISSING', message, fix: FIX_TABLE });
}

/** A picture's width or height outside the bounds of reference images refuses it; the value is not repeated. */
function checkSizes(reading: Reading, shown: Shown, names: readonly (string | null)[]): void {
  for (const name of names) {
    const value = name === null ? null : shown.values[name];
    if (value === null || value === undefined || pictureSideFits(value)) continue;
    const message = `\`${reading.ref}\` shows a picture whose field "${name}" is not a whole number from 1 to ${IMAGE_SIDE}.`;
    throw new Refused({ code: 'ENTITY_PICTURE_SIZE_INVALID', message, fix: FIX_TABLE });
  }
}

/** A link a page may not use refuses the reference; the message names the field, never the stored link (P7). */
function hrefOf(reading: Reading, shown: Shown): string | null {
  const href = termHref(shown);
  if ('href' in href) return href.href;
  const field = (shown.model.display as { href: string }).href;
  const message = `\`${reading.ref}\` shows the link of the field "${field}", which is not a link a page may use.`;
  throw new Refused({ code: 'CONTENT_URL_SCHEME', message, fix: FIX_TABLE });
}

/** The HTML data of what an entity shows: a term with its checked link, or a code picture. */
function dataOf(reading: Reading, written: WrittenEntity, shown: Shown): ReferenceData {
  const display = shown.model.display!;
  const form = { ...written, linkText: written.linkText ?? '' };
  if (display.kind === 'image') {
    const releasePath = picturePath(reading, written, shown, display.image);
    checkSizes(reading, shown, [display.width, display.height]);
    return imageData(shown, form, reading.ref, reading.state.entities.pictures!.url(releasePath));
  }
  return termData(shown, form, reading.ref, hrefOf(reading, shown));
}

/** Why an entity of this collection cannot be shown in text, or null. */
function displayProblem(bound: BoundCollection, ref: string): EntityProblem | null {
  if (bound.model.display !== null) return null;
  const message = `\`${ref}\` cannot be shown in text: its model has no "display".`;
  const fix = 'Give the model a "display" with a "label" or an "image", or reference another collection.';
  return { code: 'ENTITY_DISPLAY_UNSUPPORTED', message, fix };
}

type Precheck = { problem: EntityProblem; quiet: boolean } | { scope: string };

/** The checks before an entity is looked up: a key, a display, a scope. A problem, or the scope. */
function precheck(state: EntityResolution, item: BoundCollection, written: WrittenEntity, ref: string): Precheck {
  if (!KEY.test(written.key)) {
    const message = `\`${ref}\` is not a reference: ${KEY_RULE}.`;
    return { problem: { code: 'REFERENCE_VALUE_INVALID', message, fix: null }, quiet: true };
  }
  const display = displayProblem(item, ref);
  if (display !== null) return { problem: display, quiet: false };
  const scope = scopeOfPage(item, state.fields);
  return scope === null ? { problem: scopeMissing(item, ref), quiet: false } : { scope };
}

/** The outcome of an entity found by its key: its data, and its uses, children and pictures recorded. */
function shownOutcome(state: EntityResolution, item: BoundCollection, written: WrittenEntity, ref: string) {
  const scope = scopeOfPage(item, state.fields)!;
  const row = entityAt(item.entities, scope, written.key);
  if (row === null) {
    const message = `\`${ref}\`: the collection "${item.name}" has no entity with this key.`;
    const fix = 'Check the reference against the table: keys are case-sensitive.';
    return failed(written, ref, { code: 'ENTITY_UNKNOWN', message, fix });
  }
  const reading: Reading = { state, ref, bound: new Map(), pictures: new Set() };
  try {
    const { shown, uses } = shownEntity(reading, item, written, scope, row);
    const data = dataOf(reading, written, shown);
    state.uses.push(...uses);
    for (const [name, bound] of reading.bound) state.bound.set(name, bound);
    for (const picture of reading.pictures) state.pictures.add(picture);
    return { data, problem: null };
  } catch (error) {
    if (error instanceof Refused) return failed(written, ref, error.problem);
    throw error;
  }
}

/** Resolves one reference to an entity; its use joins the page's uses. */
export function resolveEntity(state: EntityResolution, written: WrittenEntity): EntityOutcome {
  const ref = `${written.collection}:${written.key}`;
  const item = state.entities.collections.get(written.collection)!;
  if (item.kind === 'unresolved') return { data: unknown(written, ref), problem: null };
  if (item.kind === 'unavailable') {
    return failed(written, item.code === 'COLLECTION_SECRET' ? null : ref, unavailableProblem(ref, item));
  }
  const checked = precheck(state, item, written, ref);
  if ('problem' in checked) {
    if (!checked.quiet) return failed(written, ref, checked.problem);
    return written.form === 'link' ? failed(written, null, checked.problem) : { data: null, problem: checked.problem };
  }
  return shownOutcome(state, item, written, ref);
}

/** What the page took, or null when it took nothing (its entry then has no binding). */
export function pageEntityUse(state: EntityResolution): PageEntityUse | null {
  if (state.uses.length === 0) return null;
  const names = [...state.bound.keys()].sort();
  const pick = (of: (bound: BoundCollection) => string) =>
    Object.fromEntries(names.map((name) => [name, of(state.bound.get(name)!)]));
  const pictures = state.pictures.size === 0 ? {} : { pictures: [...state.pictures].sort() };
  return {
    uses: state.uses,
    versions: pick((bound) => bound.version.id),
    mappings: pick((bound) => bound.mapping),
    rules: pick((bound) => (bound.version.record as { rules: string }).rules),
    ...pictures,
  };
}

/** A new resolution of a page's entity references. */
export function entityResolution(
  entities: PageEntities,
  page: { fields?: Readonly<Record<string, unknown>> | undefined; lang: string | null },
): EntityResolution {
  const lang = page.lang ?? SHELL_LANG;
  return { entities, fields: page.fields, lang, uses: [], bound: new Map(), pictures: new Set() };
}
