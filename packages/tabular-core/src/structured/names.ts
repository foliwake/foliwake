// Names of the structured-content vocabulary (docs/contracts/structured-content.md §1.2) and the label maps a
// model shows to people.
import { invalid, isObject, type Json, member, textAt } from './json-reader.js';

/** Model and collection names: the name of the file without `.json`; collection names are reference prefixes. */
export const NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const NAME_RULE = '1 to 32 of a-z, 0-9, "-", starting with a letter';

/** Model fields, scope page fields: the rule of page fields. */
export const FIELD_NAME = /^[a-z][a-z0-9_]{0,31}$/;
export const FIELD_NAME_RULE = '1 to 32 of a-z, 0-9, "_", starting with a letter';

/** Entity keys: what both reference forms can carry (no space, ")", backtick, ":" or "/"). */
export const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A language tag of a label map or a localized value, as page `lang`. */
export const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** Content source ids, as the site's `sources` entries name them. */
export const SOURCE_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** Collection names that would collide with another reference or link form. */
export const RESERVED_COLLECTIONS = ['asset', 'page', 'pages', 'http', 'https', 'mailto', 'tel', 'data'];

/** Texts of a label: language → 1 to 200 characters. */
const LABEL_TEXT = 200;
const LABEL_LANGUAGES = 32;

export type LabelMap = Record<string, string>;

/** A label map: 1 to 32 languages, each with one text. */
export function labelAt(value: Json | undefined, path: string): LabelMap {
  if (!isObject(value)) throw invalid(path, 'must be an object of language → text');
  const languages = Object.keys(value);
  if (languages.length === 0 || languages.length > LABEL_LANGUAGES) {
    throw invalid(path, `must name 1 to ${LABEL_LANGUAGES} languages`);
  }
  const label: LabelMap = {};
  for (const language of languages) {
    if (!LANGUAGE.test(language)) throw invalid(path, `"${language}" is not a language tag such as "en" or "en-GB"`);
    label[language] = textAt(value[language], member(path, language), LABEL_TEXT);
  }
  return label;
}

/**
 * Two sets of names are equal: the same count, and equal names one by one once sorted. No names are joined, so no
 * name can stand for two others.
 */
export function sameNames(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const [left, right] = [[...a].sort(), [...b].sort()];
  return left.every((name, i) => name === right[i]);
}

/** A collection name that is not reserved. */
export function collectionNameProblem(name: string): string | null {
  if (!NAME.test(name)) return `must be ${NAME_RULE}`;
  if (RESERVED_COLLECTIONS.includes(name)) return `"${name}" is reserved`;
  return null;
}
