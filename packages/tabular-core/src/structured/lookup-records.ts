// The records of a lookup (docs/contracts/structured-content.md §5.8): the included rows of a version, projected to
// the output's fields once for each language. A text of another language is never put in the place of a missing one: an
// optional field is null, and a required one refuses the whole lookup. Rows are sorted by key, so their order in the
// source never changes a byte.
import { TabularError } from '../errors.js';
import type { Collection } from './collection.js';
import type { LookupOutput } from './lookup-output.js';
import { fieldOf, type Model } from './model.js';
import { KEY } from './names.js';
import { type EntityRow, project, type Projected, valueOf } from './project.js';
import { scopeOf } from './records.js';

/** The records of one language and scope. */
export interface LookupRecords {
  language: string;
  /** Null for a collection without scopes. */
  scope: string | null;
  /** Sorted by key, in the order of UTF-16 code units. */
  records: { key: string; fields: Projected }[];
}

const LISTED = 20;

/** A record as a message names it. Its key and scope are public: they are in the lookup's addresses. */
function nameOf(model: Model, collection: Collection, row: EntityRow): string {
  const key = `record "${String(valueOf(row, model.key!))}"`;
  return collection.scope === null ? key : `${key} of "${String(valueOf(row, collection.scope.field))}"`;
}

function hasText(value: unknown, language: string): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.hasOwn(value, language) && Boolean((value as Record<string, unknown>)[language]);
}

interface MissingText {
  row: EntityRow;
  name: string;
  language: string;
}

/** Each text that a required localized field lacks, one at a time: a table may lack a million of them. */
function* missingTexts(model: Model, output: LookupOutput, rows: readonly EntityRow[]): Iterable<MissingText> {
  const required = output.fields.filter((name) => {
    const field = fieldOf(model, name);
    return field?.localized === true && field.required;
  });
  for (const row of rows) {
    for (const name of required) {
      const value = valueOf(row, name);
      const without = output.languages.filter((language) => !hasText(value, language));
      for (const language of without) yield { row, name, language };
    }
  }
}

/** Every required localized field has a text in every language of the lookup. The first ones without are named. */
function refuseMissingTexts(model: Model, collection: Collection, output: LookupOutput, rows: readonly EntityRow[]) {
  const named: string[] = [];
  let count = 0;
  for (const { row, name, language } of missingTexts(model, output, rows)) {
    count += 1;
    if (count > LISTED) continue;
    named.push(`${nameOf(model, collection, row)}: field "${name}" has no text in "${language}"`);
  }
  if (count === 0) return;
  const more = count > LISTED ? `; and ${count - LISTED} more` : '';
  const rule = 'A required text must be there in every language of the lookup';
  throw new TabularError('LOOKUP_TEXT_MISSING', `${named.join('; ')}${more}. ${rule}`);
}

function byScope(collection: Collection, rows: readonly EntityRow[]): [string, EntityRow[]][] {
  const scopes = new Map<string, EntityRow[]>();
  rows.forEach((row, i) => {
    const scope = scopeOf(collection, row, i + 1);
    if (collection.scope !== null && !KEY.test(scope)) {
      const rule = '1 to 64 of A-Z, a-z, 0-9, ".", "_", "-", beginning with a letter or a digit';
      throw new TabularError('ROW_INVALID', `row ${i + 1}: the scope of a lookup is ${rule}`);
    }
    if (!scopes.has(scope)) scopes.set(scope, []);
    scopes.get(scope)!.push(row);
  });
  return [...scopes].sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Before any record is made: a collection with many scopes would make the same records again and again. */
function refuseManyFiles(languages: number, scopes: number, maxFiles: number): void {
  if (languages * scopes <= maxFiles) return;
  const files = `its languages times its scopes are ${languages * scopes} files`;
  throw new TabularError('LOOKUP_REFUSED', `${files}, and at most ${maxFiles} are allowed`);
}

/**
 * The records of a lookup by language and scope, both sorted. `rows`: the entities of a version, in any order.
 * `maxFiles`: how many pairs of language and scope a version may have.
 */
export function lookupRecords(
  model: Model,
  collection: Collection,
  output: LookupOutput,
  rows: readonly EntityRow[],
  maxFiles = Infinity,
): LookupRecords[] {
  refuseMissingTexts(model, collection, output, rows);
  const keyOf = (row: EntityRow) => valueOf(row, model.key!) as string;
  const scopes = byScope(collection, rows).map(([scope, its]): [string, EntityRow[]] => [
    scope,
    its.sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1)),
  ]);
  refuseManyFiles(output.languages.length, scopes.length, maxFiles);
  const fields = [...output.fields].sort();
  return [...output.languages].sort().flatMap((language) =>
    scopes.map(([scope, its]) => ({
      language,
      scope: collection.scope === null ? null : scope,
      records: its.map((row) => ({
        key: keyOf(row),
        fields: project(model, row, fields, { language, defaultLanguage: language, isExact: true }),
      })),
    })),
  );
}
