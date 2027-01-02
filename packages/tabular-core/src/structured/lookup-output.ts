// The output form `lookup` (docs/contracts/structured-content.md §3.5): the public part of a collection, answered as
// JSON at the site's live address. Its shape, and what a site's outputs may say of each other's addresses. What the
// records look like is in lookup-records.ts.
import { inFile, invalid, item, type JsonObject, listAt, matchAt, member, notPublic, uniqueAt } from './json-reader.js';
import type { Collection } from './collection.js';
import type { ModelField } from './model-field.js';
import { fieldOf, type Model } from './model.js';
import { LANGUAGE } from './names.js';

export interface LookupOutput {
  format: 'lookup';
  /** A site path without `.json`: `<target>.json` is the current version, and the records lie below `<target>/`. */
  target: string;
  fields: string[];
  languages: string[];
  defaultLanguage: string;
}

export const LOOKUP_LANGUAGES = 32;
const TARGET = /^(\/[a-z0-9][a-z0-9._-]{0,63}){1,16}$/;
const TARGET_RULE = 'a site path such as "/data/recipes", without ".json"';
const LANGUAGE_RULE = 'a language tag such as "en" or "en-GB"';

/** The members of a lookup beside `fields`. */
export function lookupAt(object: JsonObject, path: string): Omit<LookupOutput, 'fields'> {
  const target = matchAt(object.target, member(path, 'target'), TARGET, TARGET_RULE);
  if (target.endsWith('.json')) throw invalid(member(path, 'target'), `must be ${TARGET_RULE}`);
  const at = member(path, 'languages');
  const languages = listAt(object.languages, at, 1, LOOKUP_LANGUAGES).map((language, i) =>
    matchAt(language, item(at, i), LANGUAGE, LANGUAGE_RULE),
  );
  uniqueAt(languages, at);
  const defaultLanguage = matchAt(object.defaultLanguage, member(path, 'defaultLanguage'), LANGUAGE, LANGUAGE_RULE);
  if (!languages.includes(defaultLanguage))
    throw invalid(member(path, 'defaultLanguage'), 'must be one of "languages"');
  return { format: 'lookup', target, languages, defaultLanguage };
}

/** The lookup of a collection, or null. */
export function lookupOf(collection: Collection): LookupOutput | null {
  return collection.outputs.find((output) => output.format === 'lookup') ?? null;
}

const UNSUPPORTED: Partial<Record<ModelField['type'], string>> = {
  ref: 'a lookup cannot show a field of type ref',
  file: 'a lookup cannot show a file field yet; give the address of the file in a url field',
};

/** What a lookup needs of its collection: a key, a public scope, and fields whose values stand for themselves. */
export function checkLookup(output: LookupOutput, { scope }: Collection, model: Model, path: string): void {
  if (model.key === null) throw invalid(path, 'a lookup needs a model with a key');
  if (scope !== null && !fieldOf(model, scope.field)!.public)
    throw notPublic(path, `the scope field "${scope.field}" is in the lookup's addresses, so it must be public`);
  output.fields.forEach((name, i) => {
    const why = UNSUPPORTED[fieldOf(model, name)!.type];
    if (why !== undefined) throw invalid(item(member(path, 'fields'), i), why);
  });
}

/** Whether a site path is the current version of a lookup, or lies among its records. */
export function isLookupAddress(target: string, path: string): boolean {
  return path === `${target}.json` || path.startsWith(`${target}/`);
}

/** The addresses of the outputs of all other collections, and of this one's other outputs. */
function otherAddresses(name: string, collections: readonly Collection[]): string[] {
  return collections.flatMap((other) =>
    other.outputs.flatMap((output) => {
      if (output.format === 'json') return [output.target];
      return output.format === 'lookup' && other.name !== name ? [`${output.target}.json`] : [];
    }),
  );
}

/** One lookup for a collection, and no other output at its addresses. */
export function checkLookupTargets(collections: readonly Collection[]): void {
  for (const collection of collections) {
    const lookups = collection.outputs.filter((output) => output.format === 'lookup');
    if (lookups.length === 0) continue;
    inFile(`collections/${collection.name}.json`, () => {
      if (lookups.length > 1) throw invalid('$.outputs', 'a collection has at most one lookup');
      const { target } = lookups[0]!;
      const taken = otherAddresses(collection.name, collections).find((path) => isLookupAddress(target, path));
      if (taken !== undefined)
        throw invalid('$.outputs', `the output ${taken} lies at the address of the lookup ${target}`);
    });
  }
}
