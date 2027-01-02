// `project` (docs/contracts/structured-content.md §5): the one function that produces what may reach a visitor
// from an entity. Reference HTML, block fields, JSON outputs, indexed-file payloads and row pages all call it, each
// with an explicit field list. A non-public field is refused here too, also when a static check let it through.
import type { JsonValue } from '@foliwake/indexed-file';

import { TabularError } from '../errors.js';
import { decodeSegment } from '../normalize.js';
import { displayFields } from './display.js';
import type { ModelField } from './model-field.js';
import { fieldOf, type Model } from './model.js';

/** One entity as a version holds it: every model field, `null` when missing; a localized field as language → text. */
export type EntityRow = Readonly<Record<string, JsonValue>>;

/** A field's value in a row: own members only, so a field named "constructor" never reads an inherited one. */
export function valueOf(row: EntityRow, name: string): JsonValue {
  return Object.hasOwn(row, name) ? row[name]! : null;
}

/** The SHA-256 of each `file` value an entity rendered, by field. */
export type FileDigests = Readonly<Record<string, `sha256:${string}`>>;

/** The entity a `ref` value points at, as the resolver of the page finds it in the bound version. */
export interface RefTarget {
  collection: string;
  scope: string;
  model: Model;
  row: EntityRow;
  files?: FileDigests;
}

/** Finds the target of a `ref` value; it refuses a key that is not there. */
export type RefResolver = (field: ModelField, key: string) => RefTarget;

export interface ProjectOptions {
  /** The page's language (`lang`, else the shell's language). */
  language: string;
  /** The site's default language, the fallback of a localized value. */
  defaultLanguage: string;
  /** A localized value is the text of exactly `language`: none takes its place. An empty text is null, in any field. */
  isExact?: boolean;
  /** Resolves `ref` values; needed only when a projected field is a `ref`. */
  target?: RefResolver;
}

/** The projected values of one entity: exactly the requested fields, in their order. */
export type Projected = Record<string, JsonValue>;

function refused(name: string): TabularError {
  return new TabularError('COLLECTION_NOT_PUBLIC', `"${name}" is not a public field of this model`);
}

/** The page's language, then its primary subtag, then the site's default language; else null. Exact: only the first. */
export function pickLanguage(value: JsonValue, options: ProjectOptions): JsonValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (options.isExact) return Object.hasOwn(value, options.language) ? value[options.language] || null : null;
  const fallbacks = [options.language.split('-')[0]!, options.defaultLanguage];
  for (const language of [options.language, ...fallbacks]) {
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

function isScalar(value: JsonValue): boolean {
  return value === null || typeof value !== 'object';
}

/**
 * P3: a json value cut to its listed pointers; members nobody listed are never copied. A pointer must lead to a
 * scalar: an object or a list there would publish members nobody listed, also ones that upstream adds later.
 */
export function cutJson(value: JsonValue, paths: string[]): JsonValue {
  if (value === null) return null;
  const out = Object.create(null) as Record<string, JsonValue>;
  for (const pointer of paths) {
    const segments = pointer.split('/').slice(1).map(decodeSegment);
    const found = lookup(value, segments);
    if (found === undefined) continue;
    if (!isScalar(found)) {
      throw new TabularError('ROW_INVALID', `the json path ${pointer} holds an object or a list (list its members)`);
    }
    setPath(out, segments, found);
  }
  return out;
}

/** P2.3 of a `ref`: the target's projected display, under the target model's own rule; never the key. */
function projectedRef(field: ModelField, key: JsonValue, options: ProjectOptions): JsonValue {
  if (key === null) return null;
  if (options.target === undefined) throw new Error(`project: "${field.name}" is a ref and no resolver was given`);
  const target = options.target(field, key as string);
  const inner = { language: options.language, defaultLanguage: options.defaultLanguage };
  return project(target.model, target.row, displayFields(target.model.display!), inner);
}

function projectedValue(field: ModelField, value: JsonValue, options: ProjectOptions): JsonValue {
  if (field.localized) return pickLanguage(value, options);
  if (options.isExact && value === '' && field.type !== 'json') return null;
  if (field.type === 'json' && field.paths !== null) return cutJson(value, field.paths);
  if (field.type === 'ref') return projectedRef(field, value, options);
  return value;
}

/**
 * The values of `fields` of one entity, for a visitor. A `ref` gives the target's display, one level deep: the
 * target's display names no `ref` field (the site check), so projection never recurses further.
 */
export function project(model: Model, row: EntityRow, fields: readonly string[], options: ProjectOptions): Projected {
  const out: Projected = {};
  for (const name of fields) {
    const field = fieldOf(model, name);
    if (field === undefined || !field.public) throw refused(name);
    out[name] = projectedValue(field, valueOf(row, name), options);
  }
  return out;
}
