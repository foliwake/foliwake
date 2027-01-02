// The models and collections of one site code release, checked together (docs/contracts/structured-content.md
// §3.6, §5): each collection's model exists, its mapping, row rule and scope name fields of that model, `ref`
// targets are keyed collections with a display, and every output reads public fields only. All of it runs before
// any row is read.
import { looksPersonal } from '../personal.js';
import { displayFields } from './display.js';
import type { Collection } from './collection.js';
import { inFile, invalid, item, member, notPublic } from './json-reader.js';
import { checkLookup, checkLookupTargets } from './lookup-output.js';
import type { ModelField } from './model-field.js';
import { fieldOf, fieldPath, type Model } from './model.js';
import type { Output } from './outputs.js';

/** Collections of one site. */
export const SITE_COLLECTIONS = 50;

export interface CollectionSite {
  models: ReadonlyMap<string, Model>;
  collections: ReadonlyMap<string, Collection>;
}

function fieldAtPath(model: Model, name: string, path: string): ModelField {
  const field = fieldOf(model, name);
  if (field === undefined) throw invalid(path, `"${name}" is not a field of the model "${model.name}"`);
  return field;
}

function checkMapping(collection: Collection, model: Model): void {
  for (const name of Object.keys(collection.fields)) fieldAtPath(model, name, member('$.fields', name));
}

/** One mapping of a collection's documents: every name is a field of the right kind, and never the key. */
function checkDocumentFields(mapping: 'metadata' | 'sections' | 'defaults', names: string[], model: Model): void {
  for (const name of names) {
    const at = member(`$.from.documents.${mapping}`, name);
    const field = fieldAtPath(model, name, at);
    if (name === model.key) throw invalid(at, 'the key comes from the record folder name');
    if (mapping === 'sections' && !field.localized) throw invalid(at, 'a section maps to a localized field');
    if (mapping !== 'sections' && field.localized) throw invalid(at, 'a shared field cannot be localized');
  }
}

function checkDocumentMapping({ from: { documents } }: Collection, model: Model): void {
  if (!documents) return;
  if (model.key === null) throw invalid('$.from.documents', 'the model needs a key for the record folder name');
  checkDocumentFields('metadata', Object.keys(documents.metadata), model);
  checkDocumentFields('sections', Object.keys(documents.sections), model);
  checkDocumentFields('defaults', Object.keys(documents.defaults), model);
  for (const [name, source] of Object.entries(documents.metadata)) {
    if (!fieldOf(model, name)!.public || !looksPersonal(source) || model.acknowledgePersonal.includes(name)) continue;
    const why = `this source field looks like personal data (P4); list "${name}" in the model's acknowledgePersonal`;
    throw notPublic(member('$.from.documents.metadata', name), why);
  }
}

/** The folder of a collection's documents is its own: no other collection reads it or anything in it. */
function checkDocumentRoot({ name, from }: Collection, collections: readonly Collection[]): void {
  if (!from.documents) return;
  const root = from.path.toLowerCase();
  const isShared = collections.some((other) => {
    const path = other.from.path.toLowerCase();
    return other.name !== name && other.from.source === from.source && (path === root || path.startsWith(`${root}/`));
  });
  if (isShared) throw invalid('$.from.path', 'overlaps another collection input');
}

/** P4 on the source side: a public field read from a column whose name looks personal needs the acknowledgement. */
function checkPersonalColumns(collection: Collection, model: Model): void {
  for (const [name, column] of Object.entries(collection.fields)) {
    const field = fieldOf(model, name)!;
    if (!field.public || model.acknowledgePersonal.includes(name) || !looksPersonal(column)) continue;
    throw notPublic(
      member('$.fields', name),
      `the column of "${name}" looks like personal data (P4); list "${name}" in the model's acknowledgePersonal`,
    );
  }
}

function checkRows(collection: Collection, model: Model): void {
  if (collection.rows.kind !== 'when') return;
  const path = '$.rows.when.field';
  const field = fieldAtPath(model, collection.rows.field, path);
  const expected = field.type === 'bool' ? 'boolean' : field.type === 'string' ? 'string' : null;
  if (expected === null || field.localized)
    throw invalid(path, 'must name a bool or string field that is not localized');
  if (typeof collection.rows.equals !== expected) throw invalid('$.rows.when.equals', `must be a ${expected}`);
}

function checkScope(collection: Collection, model: Model): void {
  if (collection.scope === null) return;
  const path = '$.scope.field';
  const field = fieldAtPath(model, collection.scope.field, path);
  if (field.type !== 'string' || field.localized) throw invalid(path, 'must name a string field that is not localized');
  if (field.name === model.key) throw invalid(path, 'the scope field cannot be the key field');
}

function outputPath(index: number): string {
  return item('$.outputs', index);
}

function checkOutput(output: Output, collection: Collection, model: Model, path: string): void {
  output.fields.forEach((name, i) => {
    const at = item(member(path, 'fields'), i);
    if (!fieldAtPath(model, name, at).public)
      throw notPublic(at, `"${name}" is exported, so it must say "public": true`);
  });
  if (output.format === 'lookup') checkLookup(output, collection, model, path);
}

function checkCollection(collection: Collection, models: ReadonlyMap<string, Model>): void {
  const model = models.get(collection.model);
  if (model === undefined) throw invalid('$.model', `there is no models/${collection.model}.json`);
  checkMapping(collection, model);
  checkDocumentMapping(collection, model);
  checkPersonalColumns(collection, model);
  checkRows(collection, model);
  checkScope(collection, model);
  collection.outputs.forEach((output, i) => checkOutput(output, collection, model, outputPath(i)));
}

/** A `ref` field names a collection with keys and a display: a reference shows the target's display. */
function checkRefs(model: Model, site: CollectionSite): void {
  for (const field of model.fields.filter((f) => f.type === 'ref')) {
    const path = member(fieldPath(model, field.name), 'collection');
    const target = site.collections.get(field.collection!);
    if (target === undefined) throw invalid(path, `there is no collections/${field.collection}.json`);
    const targetModel = site.models.get(target.model);
    if (targetModel === undefined) continue;
    if (targetModel.key === null)
      throw invalid(path, `"${field.collection}" has no key, so nothing can point at a row`);
    if (targetModel.display === null) throw invalid(path, `the model of "${field.collection}" has no display`);
    if (model.display !== null && displayFields(model.display).includes(field.name)) {
      checkOneLevel(targetModel, path, field.collection!);
    }
  }
}

/** A display shows a `ref` as its target's display: that one names no `ref`, so a reference is one level deep. */
function checkOneLevel(target: Model, path: string, collection: string): void {
  const names = displayFields(target.display!);
  if (names.some((name) => fieldOf(target, name)?.type === 'ref')) {
    throw invalid(path, `the display shows this field, and the display of "${collection}" shows a ref field too`);
  }
}

/** One file per name: a second model or collection of one name is refused, never silently replaced. */
function checkUnique(kind: 'models' | 'collections', names: string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    const second = () => {
      throw invalid('$', `is a second ${kind} file named "${name}"`);
    };
    if (seen.has(name)) inFile(`${kind}/${name}.json`, second);
    seen.add(name);
  }
}

/**
 * Checks the models and collections of one site together. Refusals name the file and the JSON path. Whether
 * `from.source` is a source of the same site, and whether its item is a table of a supported format, is checked
 * when the table is acquired: the site's sources are not part of its code.
 */
export function checkCollectionSite(models: Model[], collections: Collection[]): CollectionSite {
  if (collections.length > SITE_COLLECTIONS) {
    throw invalid('$', `a site has at most ${SITE_COLLECTIONS} collections, this one has ${collections.length}`);
  }
  checkUnique(
    'models',
    models.map((model) => model.name),
  );
  checkUnique(
    'collections',
    collections.map((collection) => collection.name),
  );
  const site: CollectionSite = {
    models: new Map(models.map((model) => [model.name, model])),
    collections: new Map(collections.map((collection) => [collection.name, collection])),
  };
  for (const collection of collections) {
    inFile(`collections/${collection.name}.json`, () => {
      checkCollection(collection, site.models);
      checkDocumentRoot(collection, collections);
    });
  }
  checkLookupTargets(collections);
  for (const model of models) inFile(`models/${model.name}.json`, () => checkRefs(model, site));
  return site;
}
