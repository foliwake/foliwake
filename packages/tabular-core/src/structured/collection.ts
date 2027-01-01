// A collection, `collections/<name>.json` in site code (docs/contracts/structured-content.md §3): the model of its
// entities, the place its rows come from, the column mapping, which rows are public, the scope and the outputs.
// The mapping is data only: a column name or a JSON pointer, never an expression. Checks that need the model are
// in site.ts.
import {
  canonicalText,
  has,
  inFile,
  invalid,
  isObject,
  item,
  listAt,
  type Json,
  type JsonObject,
  matchAt,
  member,
  objectAt,
  parseConfigJson,
  textAt,
  uniqueAt,
} from './json-reader.js';
import { collectionNameProblem, FIELD_NAME, FIELD_NAME_RULE, LANGUAGE, NAME, NAME_RULE, SOURCE_ID } from './names.js';
import { type DocumentMapping, documentMappingAt } from './document-config.js';
import { type Output, outputsAt } from './outputs.js';

export const COLLECTION_SCHEMA = 'foliwake-collection/1';

/** The id of a site's primary source (the one whose pages have bare IDs): the default of `from.source`. */
export const PRIMARY_SOURCE = 'content';

export interface CollectionSource {
  /** The id of a content source of the same site; written as `content`, the primary source, when omitted. */
  source: string;
  /** The item inside that source's own root: folders and a name, never an upstream ID, an absolute path or "..". */
  path: string;
  /** Sheets only: the tab; null is the first tab. */
  tab: string | null;
  /** A folder of collection documents with one `<language>.md` in each record folder. */
  documents?: DocumentMapping;
}

/** P2: which rows are public. */
export type RowRule = { kind: 'when'; field: string; equals: string | boolean } | { kind: 'acknowledge' };

export interface Scope {
  /** The model field that holds a row's scope. */
  field: string;
  /** The page field that picks the scope of a page. */
  page: string;
}

export interface CollectionDelivery {
  fields: string[];
  languages: string[];
  defaultLanguage: string;
}

export interface Collection {
  name: string;
  model: string;
  from: CollectionSource;
  /** Model field → source column name or JSON pointer, as written. A field not listed reads its own name. */
  fields: Record<string, string>;
  rows: RowRule;
  scope: Scope | null;
  outputs: Output[];
  /** Opts a keyed collection into independently reviewed public lookup releases. */
  delivery?: CollectionDelivery;
}

const SOURCE_PATH_CHARS = 512;
const COLUMN_CHARS = 256;
const POINTER = /^(\/[^/]{1,64}){1,8}$/;

/** A relative path inside the source's root: segments that are not empty, ".", or "..", and no backslash. */
function sourcePathAt(value: Json | undefined, path: string): string {
  const text = textAt(value, path, SOURCE_PATH_CHARS);
  const segments = text.split('/');
  if (text.includes('\\') || segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw invalid(path, 'must be a path inside the source, such as "Data/Events": no leading "/", no "..", no "\\"');
  }
  return text;
}

function fromAt(value: Json | undefined, path: string): CollectionSource {
  const object = objectAt(value, path, ['path'], ['source', 'tab', 'documents']);
  const source = has(object, 'source')
    ? matchAt(object.source, member(path, 'source'), SOURCE_ID, 'the id of a content source of this site')
    : PRIMARY_SOURCE;
  const from: CollectionSource = {
    source,
    path: sourcePathAt(object.path, member(path, 'path')),
    tab: has(object, 'tab') ? textAt(object.tab, member(path, 'tab'), 100) : null,
  };
  if (has(object, 'documents')) {
    if (has(object, 'tab')) throw invalid(member(path, 'tab'), 'cannot be used with a document folder');
    if (from.path.split('/').some((segment) => segment.startsWith('.')))
      throw invalid(member(path, 'path'), 'a document folder cannot contain hidden path segments');
    from.documents = documentMappingAt(object.documents, member(path, 'documents'));
  }
  return from;
}

/** A column name, or a JSON pointer (it starts with "/") of at most 8 segments for JSON sources. */
function columnAt(value: Json | undefined, path: string): string {
  const column = textAt(value, path, COLUMN_CHARS);
  if (column.startsWith('/') && (!POINTER.test(column) || /~(?![01])/.test(column))) {
    throw invalid(path, 'a JSON pointer has 1 to 8 segments of 1 to 64 characters, "~" only as "~0" or "~1"');
  }
  return column;
}

function mappingAt(value: Json | undefined, path: string): Record<string, string> {
  if (!isObject(value)) throw invalid(path, 'must be an object of model field → source column');
  // Prototype-free: a field named "constructor" is an ordinary member, never an inherited one.
  const mapping = Object.create(null) as Record<string, string>;
  for (const [field, column] of Object.entries(value)) {
    if (!FIELD_NAME.test(field)) throw invalid(path, `"${field}" is not a field name (${FIELD_NAME_RULE})`);
    mapping[field] = columnAt(column, member(path, field));
  }
  return mapping;
}

function rowsAt(value: Json | undefined, name: string, path: string): RowRule {
  if (isObject(value) && has(value, 'acknowledge')) {
    const object = objectAt(value, path, ['acknowledge'], []);
    const expected = `every row of ${name} is public`;
    if (object.acknowledge !== expected) throw invalid(member(path, 'acknowledge'), `must be "${expected}"`);
    return { kind: 'acknowledge' };
  }
  const object = objectAt(value, path, ['when'], []);
  const at = member(path, 'when');
  const when = objectAt(object.when, at, ['field', 'equals'], []);
  if (typeof when.equals !== 'string' && typeof when.equals !== 'boolean') {
    throw invalid(member(at, 'equals'), 'must be a string or true or false');
  }
  if (typeof when.equals === 'string') canonicalText(when.equals, member(at, 'equals'));
  return {
    kind: 'when',
    field: matchAt(when.field, member(at, 'field'), FIELD_NAME, FIELD_NAME_RULE),
    equals: when.equals,
  };
}

function scopeAt(value: Json | undefined, path: string): Scope {
  const object = objectAt(value, path, ['field', 'page'], []);
  return {
    field: matchAt(object.field, member(path, 'field'), FIELD_NAME, FIELD_NAME_RULE),
    page: matchAt(object.page, member(path, 'page'), FIELD_NAME, `a page field name (${FIELD_NAME_RULE})`),
  };
}

function refuseLater(object: JsonObject): void {
  if (has(object, 'pages')) throw invalid('$.pages', 'pages made from rows are not supported yet');
}

function deliveryAt(value: Json | undefined): CollectionDelivery {
  const at = '$.delivery';
  const object = objectAt(value, at, ['fields', 'languages', 'defaultLanguage'], []);
  const fields = listAt(object.fields, `${at}.fields`, 1, 64).map((value, i) =>
    matchAt(value, item(`${at}.fields`, i), FIELD_NAME, FIELD_NAME_RULE),
  );
  const languages = listAt(object.languages, `${at}.languages`, 1, 32).map((value, i) =>
    matchAt(value, item(`${at}.languages`, i), LANGUAGE, 'a language tag'),
  );
  uniqueAt(fields, `${at}.fields`);
  uniqueAt(languages, `${at}.languages`);
  const languagePath = `${at}.defaultLanguage`;
  const defaultLanguage = matchAt(object.defaultLanguage, languagePath, LANGUAGE, 'a language tag');
  if (!languages.includes(defaultLanguage)) throw invalid(languagePath, 'must be listed in languages');
  return { fields, languages, defaultLanguage };
}

function collectionAt(name: string, value: Json): Collection {
  const object = objectAt(
    value,
    '$',
    ['schema', 'model', 'from', 'rows'],
    ['fields', 'scope', 'outputs', 'pages', 'delivery'],
  );
  if (object.schema !== COLLECTION_SCHEMA) throw invalid('$.schema', `must be "${COLLECTION_SCHEMA}"`);
  refuseLater(object);
  return {
    name,
    model: matchAt(object.model, '$.model', NAME, `a model name (${NAME_RULE})`),
    from: fromAt(object.from, '$.from'),
    fields: has(object, 'fields')
      ? mappingAt(object.fields, '$.fields')
      : (Object.create(null) as Record<string, string>),
    rows: rowsAt(object.rows, name, '$.rows'),
    scope: has(object, 'scope') ? scopeAt(object.scope, '$.scope') : null,
    outputs: has(object, 'outputs') ? outputsAt(object.outputs, '$.outputs') : [],
    ...(has(object, 'delivery') ? { delivery: deliveryAt(object.delivery) } : {}),
  };
}

/** Parses and checks `collections/<name>.json`. Refusals read `collections/<name>.json $.rows: …`. */
export function parseCollection(name: string, text: string): Collection {
  return inFile(`collections/${name}.json`, () => {
    const problem = collectionNameProblem(name);
    if (problem !== null) throw invalid('$', `the collection name ${problem}`);
    return collectionAt(name, parseConfigJson(text));
  });
}
