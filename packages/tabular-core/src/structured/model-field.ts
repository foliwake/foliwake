// One field of a model (docs/contracts/structured-content.md §2.2 to §2.4): its type, the keys only that type may
// carry, and the value checks. Each refusal names the JSON path of the part it refuses.
import { COLUMN_TYPES } from '../dataset.js';
import {
  canonicalText,
  flagAt,
  has,
  intAt,
  invalid,
  item,
  type Json,
  type JsonObject,
  listAt,
  matchAt,
  member,
  objectAt,
  textAt,
  uniqueAt,
} from './json-reader.js';
import { FIELD_NAME, FIELD_NAME_RULE, type LabelMap, labelAt, NAME, NAME_RULE } from './names.js';
import { compilePattern, PatternProblem } from './pattern.js';

export const FIELD_TYPES = [...COLUMN_TYPES, 'ref', 'file', 'url'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** File kinds a `file` field may name (the engine's kinds of files). */
export const FILE_KINDS = ['image', 'audio', 'geojson', 'text', 'indexed', 'video'] as const;

export interface FieldChecks {
  pattern: string | null;
  maxLength: number | null;
  enum: string[] | null;
  min: number | null;
  max: number | null;
}

export interface FileRule {
  /** The kinds the field accepts; null accepts every kind. */
  kinds: string[] | null;
  /** True: a picture shipped with the site code (`"from": "code"`). */
  fromCode: boolean;
}

export interface ModelField {
  name: string;
  type: FieldType;
  required: boolean;
  public: boolean;
  localized: boolean;
  label: LabelMap | null;
  /** `json` only: the JSON pointers kept, or null when the whole value is acknowledged public. */
  paths: string[] | null;
  checks: FieldChecks;
  /** `ref` only: the collection whose key the value is. */
  collection: string | null;
  /** `file` only. */
  file: FileRule | null;
}

const COMMON = ['required', 'public', 'localized', 'label'];
const BY_TYPE: Partial<Record<FieldType, string[]>> = {
  string: ['pattern', 'maxLength', 'enum'],
  int: ['min', 'max'],
  json: ['paths', 'acknowledgeSubtree'],
  ref: ['collection'],
  file: ['kinds', 'from'],
};
const LOCALIZABLE: FieldType[] = ['string', 'markdown'];
const MAX_LENGTH = 65_536;
const ENUM_VALUES = 256;
const JSON_PATHS = 64;

function typeAt(value: Json | undefined, path: string): FieldType {
  if (!FIELD_TYPES.includes(value as FieldType)) throw invalid(path, `must be one of ${FIELD_TYPES.join(', ')}`);
  return value as FieldType;
}

function patternAt(value: Json | undefined, path: string): string {
  if (typeof value !== 'string') throw invalid(path, 'must be a string');
  canonicalText(value, path);
  try {
    return compilePattern(value).source;
  } catch (error) {
    if (error instanceof PatternProblem) throw invalid(path, error.message);
    throw error;
  }
}

function enumAt(value: Json | undefined, path: string): string[] {
  const values = listAt(value, path, 1, ENUM_VALUES).map((v, i) => textAt(v, item(path, i), 200));
  uniqueAt(values, path);
  return values;
}

function boundsAt(object: JsonObject, path: string): { min: number | null; max: number | null } {
  const bound = (name: string) =>
    has(object, name)
      ? intAt(object[name], member(path, name), -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
      : null;
  const min = bound('min');
  const max = bound('max');
  if (min !== null && max !== null && min > max) throw invalid(member(path, 'min'), 'is above "max"');
  return { min, max };
}

function checksAt(object: JsonObject, path: string): FieldChecks {
  const optional = <T>(name: string, read: (v: Json | undefined, p: string) => T): T | null =>
    has(object, name) ? read(object[name], member(path, name)) : null;
  return {
    pattern: optional('pattern', patternAt),
    maxLength: optional('maxLength', (v, p) => intAt(v, p, 1, MAX_LENGTH)),
    enum: optional('enum', enumAt),
    ...boundsAt(object, path),
  };
}

function jsonPointerAt(value: Json | undefined, path: string): string {
  const pointer = matchAt(value, path, /^(\/[^/]{1,64}){1,16}$/, 'a JSON pointer of object members, such as "/mon"');
  if (/~(?![01])/.test(pointer)) throw invalid(path, 'has a "~" that is not "~0" or "~1"');
  return canonicalText(pointer, path);
}

/** P3: a json field names its paths or acknowledges the whole value as public. */
function jsonPathsAt(object: JsonObject, name: string, path: string): string[] | null {
  if (has(object, 'paths') === has(object, 'acknowledgeSubtree')) {
    throw invalid(path, 'a json field needs exactly one of "paths" or "acknowledgeSubtree"');
  }
  if (has(object, 'acknowledgeSubtree')) {
    const expected = `all of ${name} is public`;
    if (object.acknowledgeSubtree !== expected)
      throw invalid(member(path, 'acknowledgeSubtree'), `must be "${expected}"`);
    return null;
  }
  const at = member(path, 'paths');
  const pointers = listAt(object.paths, at, 1, JSON_PATHS).map((p, i) => jsonPointerAt(p, item(at, i)));
  uniqueAt(pointers, at);
  return pointers;
}

function fileRuleAt(object: JsonObject, path: string): FileRule {
  let kinds: string[] | null = null;
  if (has(object, 'kinds')) {
    const at = member(path, 'kinds');
    const rule = `one of ${FILE_KINDS.join(', ')}`;
    kinds = listAt(object.kinds, at, 1, FILE_KINDS.length).map((k, i) =>
      matchAt(k, item(at, i), new RegExp(`^(${FILE_KINDS.join('|')})$`), rule),
    );
    uniqueAt(kinds, at);
  }
  if (has(object, 'from') && object.from !== 'code') throw invalid(member(path, 'from'), 'must be "code"');
  // Site code ships pictures only: a field of code files whose kinds leave out pictures could name none.
  if (has(object, 'from') && kinds !== null && !kinds.includes('image')) {
    throw invalid(member(path, 'kinds'), 'a field with "from": "code" names pictures, so its kinds include image');
  }
  return { kinds, fromCode: has(object, 'from') };
}

function checkLocalized(type: FieldType, localized: boolean, path: string): void {
  if (localized && !LOCALIZABLE.includes(type)) {
    throw invalid(member(path, 'localized'), `only a ${LOCALIZABLE.join(' or ')} field is localized`);
  }
}

/** A member that only another type may carry: `"pattern"` on an int field. */
function refuseForeignMembers(object: JsonObject, type: FieldType, path: string): void {
  for (const [owner, names] of Object.entries(BY_TYPE)) {
    if (owner === type) continue;
    const foreign = names.find((name) => has(object, name));
    if (foreign !== undefined) throw invalid(member(path, foreign), `only a ${owner} field has "${foreign}"`);
  }
}

function refCollectionAt(object: JsonObject, path: string): string {
  if (!has(object, 'collection')) throw invalid(path, 'a ref field needs "collection"');
  return matchAt(object.collection, member(path, 'collection'), NAME, NAME_RULE);
}

/** One entry of a model's `fields`. */
export function fieldAt(value: Json, path: string): ModelField {
  const object = objectAt(value, path, ['name', 'type'], [...COMMON, ...Object.values(BY_TYPE).flat()]);
  const name = matchAt(object.name, member(path, 'name'), FIELD_NAME, FIELD_NAME_RULE);
  const type = typeAt(object.type, member(path, 'type'));
  refuseForeignMembers(object, type, path);
  const localized = flagAt(object, 'localized', path);
  checkLocalized(type, localized, path);
  return {
    name,
    type,
    required: flagAt(object, 'required', path),
    public: flagAt(object, 'public', path),
    localized,
    label: has(object, 'label') ? labelAt(object.label, member(path, 'label')) : null,
    paths: type === 'json' ? jsonPathsAt(object, name, path) : null,
    checks: checksAt(object, path),
    collection: type === 'ref' ? refCollectionAt(object, path) : null,
    file: type === 'file' ? fileRuleAt(object, path) : null,
  };
}
