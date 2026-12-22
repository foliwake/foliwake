// Whether a collection version made under one set of rules can answer under another
// (docs/contracts/structured-content.md §6.8). It can only when the new rules read a subset of what the version
// holds: a field removed or made private, a new optional field, labels, the display, wider checks. It cannot when a
// field is made public, when the rows, the scope, the key, a type, `required`, a `ref` target or the normalizer
// change, or when a check is tighter. One pure function over two rules blobs (§4.2); the mapping is not in them.
import type { JsonValue } from '@foliwake/indexed-file';

import { digestOf } from './records.js';

/** The members of a field in a rules blob that the function reads. */
interface FieldRules {
  name: string;
  type: string;
  required: boolean;
  public: boolean;
  localized: boolean;
  paths: string[] | null;
  checks: {
    pattern: string | null;
    maxLength: number | null;
    enum: string[] | null;
    min: number | null;
    max: number | null;
  };
  collection: string | null;
  file: { kinds: string[] | null; fromCode: boolean } | null;
}

interface RulesView {
  schema: string;
  key: string | null;
  fields: FieldRules[];
  rows: JsonValue;
  scope: JsonValue;
  normalizer: string;
}

/** Code points of a `string` value whose field has no `maxLength` (§7). */
const STRING_CHARS = 200;

/** Equal as canonical JSON: a blob read back from the store has its members in another order than a fresh one. */
const same = (a: unknown, b: unknown) => digestOf(a ?? null) === digestOf(b ?? null);

function view(blob: JsonValue): RulesView {
  const rules = blob as unknown as Record<string, unknown>;
  const model = (rules.model ?? {}) as Record<string, unknown>;
  return {
    schema: String(rules.schema),
    key: (model.key ?? null) as string | null,
    fields: (Array.isArray(model.fields) ? model.fields : []) as FieldRules[],
    rows: (rules.rows ?? null) as JsonValue,
    scope: (rules.scope ?? null) as JsonValue,
    normalizer: String(rules.normalizer),
  };
}

/** Every member of `next` is in `before`; a null `next` allows everything, a null `before` nothing narrower. */
function widerList(before: readonly string[] | null, next: readonly string[] | null): boolean {
  if (next === null) return true;
  return before !== null && before.every((value) => next.includes(value));
}

/** A lower bound that is absent or not higher, an upper bound that is absent or not lower. */
const lowerKept = (before: number | null, next: number | null) => next === null || (before !== null && next <= before);
const upperKept = (before: number | null, next: number | null) => next === null || (before !== null && next >= before);

function maxLengthOf(field: FieldRules): number | null {
  return field.type === 'string' ? (field.checks.maxLength ?? STRING_CHARS) : field.checks.maxLength;
}

/** Why the checks of a field are tighter now, or null when every value they took still passes. */
function tighterCheck(before: FieldRules, next: FieldRules): string | null {
  const { checks: was } = before;
  const { checks: now } = next;
  if (now.pattern !== null && now.pattern !== was.pattern) return 'its pattern';
  if (!upperKept(maxLengthOf(before), maxLengthOf(next))) return 'its maximum length';
  if (!widerList(was.enum, now.enum)) return 'its allowed values';
  if (!lowerKept(was.min, now.min)) return 'its minimum';
  if (!upperKept(was.max, now.max)) return 'its maximum';
  if (!widerList(before.file?.kinds ?? null, next.file?.kinds ?? null)) return 'its kinds of files';
  return null;
}

/**
 * The JSON pointers of a `json` field: each listed one is checked and made public (null: the whole value is public
 * and nothing is checked). Fewer pointers read less; dropping the list of a private field drops its checks.
 */
function pathsKept(before: string[] | null, next: FieldRules): boolean {
  if (same(before, next.paths)) return true;
  if (before === null) return false;
  return next.paths === null ? !next.public : next.paths.every((pointer) => before.includes(pointer));
}

/** Why a field present in both sets of rules cannot be read from the version, or null. */
function fieldChange(before: FieldRules, next: FieldRules): string | null {
  const name = `the field "${next.name}"`;
  if (next.public && !before.public) return `${name} is made public`;
  if (next.type !== before.type || next.localized !== before.localized) return `the type of ${name} changes`;
  if (next.required !== before.required) return `whether ${name} is required changes`;
  if (next.collection !== before.collection) return `the collection ${name} links to changes`;
  if ((next.file?.fromCode ?? false) !== (before.file?.fromCode ?? false)) return `where ${name} is read changes`;
  if (!pathsKept(before.paths, next)) return `the JSON paths of ${name} change`;
  const check = tighterCheck(before, next);
  return check === null ? null : `${name} has a tighter check (${check})`;
}

/** Why the fields of `next` cannot be read from a version made under `before`, or null. */
function fieldsChange(before: readonly FieldRules[], next: readonly FieldRules[]): string | null {
  for (const field of next) {
    const was = before.find((candidate) => candidate.name === field.name);
    if (was === undefined) {
      if (field.required) return `the new field "${field.name}" is required`;
      continue; // a new optional field reads as null
    }
    const change = fieldChange(was, field);
    if (change !== null) return change;
  }
  return null; // a field removed, or made private: `project` leaves it out
}

/**
 * Why a version made under the rules `bound` cannot answer under the rules `compiling`, or null when it can. Equal
 * rules can; any other rules can only when they read a subset of what the version holds. Never names a value.
 */
export function reuseRefusal(bound: JsonValue, compiling: JsonValue): string | null {
  if (same(bound, compiling)) return null;
  const was = view(bound);
  const now = view(compiling);
  if (was.schema !== now.schema || was.normalizer !== now.normalizer) return 'the rules that read cells change';
  if (was.key !== now.key) return 'the key field changes';
  if (!same(was.rows, now.rows)) return 'the rule of which rows are public changes';
  if (!same(was.scope, now.scope)) return 'the scope changes';
  return fieldsChange(was.fields, now.fields);
}

/** The fields public under `bound` that `compiling` removes or makes private: they stay in published HTML. */
export function fieldsMadePrivate(bound: JsonValue, compiling: JsonValue): string[] {
  const now = view(compiling).fields;
  const isPublicNow = (name: string) => now.some((field) => field.name === name && field.public);
  return view(bound)
    .fields.filter((field) => field.public && !isPublicNow(field.name))
    .map((field) => field.name)
    .sort();
}
