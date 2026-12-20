// `project` (docs/contracts/structured-content.md §5): the one function that produces what may reach a visitor
// from an entity. Reference HTML, block fields, JSON outputs, indexed-file payloads and row pages all call it, each
// with an explicit field list. A non-public field is refused here too, also when a static check let it through.
import type { JsonValue } from '@foliwake/indexed-file';

import { TabularError } from '../errors.js';
import { decodeSegment } from '../normalize.js';
import type { ModelField } from './model-field.js';
import { fieldOf, type Model } from './model.js';

/** One entity as a version holds it: every model field, `null` when missing; a localized field as language → text. */
export type EntityRow = Readonly<Record<string, JsonValue>>;

export interface ProjectOptions {
  /** The page's language (`lang`, else the shell's language). */
  language: string;
  /** The site's default language, the fallback of a localized value. */
  defaultLanguage: string;
}

/** The projected values of one entity: exactly the requested fields, in their order. */
export type Projected = Record<string, JsonValue>;

function refused(name: string): TabularError {
  return new TabularError('COLLECTION_NOT_PUBLIC', `"${name}" is not a public field of this model`);
}

/** The page's language, then its primary subtag, then the site's default language; else null. */
export function pickLanguage(value: JsonValue, options: ProjectOptions): JsonValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const primary = options.language.split('-')[0]!;
  for (const language of [options.language, primary, options.defaultLanguage]) {
    if (Object.hasOwn(value, language) && value[language] !== null) return value[language]!;
  }
  return null;
}

function lookup(value: JsonValue, segments: string[]): JsonValue | undefined {
  let node: JsonValue | undefined = value;
  for (const segment of segments) {
    if (node === null || typeof node !== 'object' || Array.isArray(node) || !Object.hasOwn(node, segment)) {
      return undefined;
    }
    node = node[segment];
  }
  return node;
}

function setPath(target: Record<string, JsonValue>, segments: string[], value: JsonValue): void {
  let node = target;
  for (const segment of segments.slice(0, -1)) {
    if (!Object.hasOwn(node, segment)) node[segment] = Object.create(null) as Record<string, JsonValue>;
    node = node[segment] as Record<string, JsonValue>;
  }
  node[segments[segments.length - 1]!] = value;
}

/** P3: a json value cut to its listed pointers; members nobody listed are never copied. */
export function cutJson(value: JsonValue, paths: string[]): JsonValue {
  if (value === null) return null;
  const out = Object.create(null) as Record<string, JsonValue>;
  for (const pointer of paths) {
    const segments = pointer.split('/').slice(1).map(decodeSegment);
    const found = lookup(value, segments);
    if (found !== undefined) setPath(out, segments, found);
  }
  return out;
}

function projectedValue(field: ModelField, value: JsonValue, options: ProjectOptions): JsonValue {
  if (field.localized) return pickLanguage(value, options);
  if (field.type === 'json' && field.paths !== null) return cutJson(value, field.paths);
  return value;
}

/** The values of `fields` of one entity, for a visitor. A `ref` value stays the target's key. */
export function project(model: Model, row: EntityRow, fields: readonly string[], options: ProjectOptions): Projected {
  const out: Projected = {};
  for (const name of fields) {
    const field = fieldOf(model, name);
    if (field === undefined || !field.public) throw refused(name);
    out[name] = projectedValue(field, row[name] ?? null, options);
  }
  return out;
}
