// Open page fields (content-components.md §2.2, "Page fields"): a front matter key the engine does not
// know is kept as page metadata when its name and value have the shape below. The values land in
// `entry.metadata.fields` of the release and can be columns of a query index (query.yaml).

import type { Pair } from 'yaml';
import { PAGE_FIELD_NAME_MAX_LENGTH, PAGE_FIELD_NAME_PATTERN } from '@foliwake/release-formats/constants';
import { describeNode, isScalar, isSeq } from '@foliwake/release-formats/yaml';

/** One page field: a line of text or a list of them. */
export type PageFieldValue = string | string[];

/** The page fields of one page, by name (front matter order). */
export type PageFields = Record<string, PageFieldValue>;

export const PAGE_FIELD_LIMITS = Object.freeze({
  /** Characters of a field name (a lower-case letter, then lower-case letters, digits and `_`). */
  nameLength: PAGE_FIELD_NAME_MAX_LENGTH,
  /** Code points of one text value (also of each list item). */
  valueChars: 500,
  /** Items of one list. */
  listItems: 20,
  /** Fields of one page. */
  fields: 32,
});

// C0 and C1 control characters, DEL included (a field value is one line of plain text).
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;

/** Whether `name` can be the name of a page field (shape only; known front matter keys are not fields). */
export function isPageFieldName(name: string): boolean {
  return name.length <= PAGE_FIELD_LIMITS.nameLength && PAGE_FIELD_NAME_PATTERN.test(name);
}

/** A rejected page field: its diagnostic code, where, the message and the fix. */
export interface PageFieldProblem {
  code: 'CONTENT_FRONT_MATTER_FIELD_TYPE' | 'CONTENT_FRONT_MATTER_FIELD_LIMIT';
  node: unknown;
  message: string;
  fix: string;
}

export type PageFieldRead = { value: PageFieldValue | null; problem?: undefined } | { value?: undefined; problem: PageFieldProblem };

const codePoints = (text: string): number => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};

/** Why `text` cannot be a page field value (null: it can): a control character, or more than the allowed characters. */
export function pageFieldTextIssue(text: string): 'control' | 'length' | null {
  if (CONTROL.test(text)) return 'control';
  if (text.length > PAGE_FIELD_LIMITS.valueChars && codePoints(text) > PAGE_FIELD_LIMITS.valueChars) return 'length';
  return null;
}

// Why one text value cannot be stored (null: it can). `what` names it in messages.
function textProblem(text: string, node: unknown, what: string): PageFieldProblem | null {
  const issue = pageFieldTextIssue(text);
  if (issue === 'control') {
    return {
      code: 'CONTENT_FRONT_MATTER_FIELD_TYPE',
      node,
      message: `${what} must be one line of text without control characters.`,
      fix: 'Write the value on one line.',
    };
  }
  if (issue === 'length') {
    return {
      code: 'CONTENT_FRONT_MATTER_FIELD_LIMIT',
      node,
      message: `${what} has ${codePoints(text)} characters; at most ${PAGE_FIELD_LIMITS.valueChars} are allowed.`,
      fix: 'Shorten the value.',
    };
  }
  return null;
}

/**
 * The value of the page field `name` (a key of `pair`, already checked with isPageFieldName):
 * the text or list of texts it holds, null when it has no value (as an absent key), or why it
 * cannot be stored. Values are never coerced: `42` is a number, not "42".
 */
export function readPageField(name: string, pair: Pair<unknown, unknown>, sourceOf: (node: unknown) => string): PageFieldRead {
  const value = pair.value;
  if (!value || (isScalar(value) && value.value === null)) return { value: null };
  const label = `Front matter field "${name}"`;
  if (isScalar(value)) {
    if (typeof value.value !== 'string') {
      return {
        problem: {
          code: 'CONTENT_FRONT_MATTER_FIELD_TYPE',
          node: value,
          message: `${label} must be text or a list of texts, found ${describeNode(value)}.`,
          fix: `Quote it: \`${name}: "${sourceOf(value)}"\`.`,
        },
      };
    }
    const problem = textProblem(value.value, value, label);
    return problem ? { problem } : { value: value.value };
  }
  if (!isSeq(value)) {
    return {
      problem: {
        code: 'CONTENT_FRONT_MATTER_FIELD_TYPE',
        node: value,
        message: `${label} must be text or a list of texts, found ${describeNode(value)}.`,
        fix: `Write \`${name}: text\` or \`${name}: [one, two]\`.`,
      },
    };
  }
  if (value.items.length > PAGE_FIELD_LIMITS.listItems) {
    return {
      problem: {
        code: 'CONTENT_FRONT_MATTER_FIELD_LIMIT',
        node: value,
        message: `${label} lists ${value.items.length} items; at most ${PAGE_FIELD_LIMITS.listItems} are allowed.`,
        fix: 'List fewer items.',
      },
    };
  }
  const items: string[] = [];
  for (const [i, item] of value.items.entries()) {
    const what = `Item ${i + 1} of front matter field "${name}"`;
    if (!isScalar(item) || typeof item.value !== 'string') {
      const fix = isScalar(item) && item.value !== null ? `Quote it: "${sourceOf(item)}".` : 'Write each item as one line of text.';
      return { problem: { code: 'CONTENT_FRONT_MATTER_FIELD_TYPE', node: item, message: `${what} must be text, found ${describeNode(item)}.`, fix } };
    }
    const problem = textProblem(item.value, item, what);
    if (problem) return { problem };
    items.push(item.value);
  }
  return { value: items };
}

/** The value of one index cell for a page field: text as is, a list as JSON text, "" when the page has none. */
export function pageFieldCell(fields: Readonly<PageFields> | undefined, name: string): string {
  if (!fields || !Object.hasOwn(fields, name)) return '';
  const value = fields[name];
  return typeof value === 'string' ? value : JSON.stringify(value);
}
