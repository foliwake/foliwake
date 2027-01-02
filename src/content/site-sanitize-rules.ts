// Attribute rules the site sanitizer (render.ts) adds for block and section HTML, each from validated values only.
import type { Options as SanitizeSchema } from 'rehype-sanitize';
import { ITEM_TAG, fieldKindsByTag } from './field-kinds.js';
import { OPTION_ID_PATTERN } from './schemas.js';

/** The sanitizer's attribute rules, by tag. */
export type AttributeRules = NonNullable<SanitizeSchema['attributes']>;

const VARIANT_WORD = /^[^\s<>"'`]{1,128}$/;
const NAMED_ROOT = new Set<unknown>(['className', 'dataComponent']);

/**
 * The root elements of blocks (`tags`): the names of the page's blocks and the word after a name. Whatever else `rules`
 * allow on such a tag stays. An argument is any word that the block's own pattern takes (block-variants.ts). It is
 * literal text, escaped when serialized, so nothing but its name is checked here.
 */
export function blockRootAllowances(
  rules: AttributeRules,
  tags: readonly string[],
  names: readonly string[],
): AttributeRules {
  const root: AttributeRules[string] = [
    ['className', ...names],
    ['dataComponent', ...names],
    ['dataVariant', VARIANT_WORD],
    'dataArgument',
  ];
  const isNamed = (entry: string | unknown[]) => Array.isArray(entry) && NAMED_ROOT.has(entry[0]);
  const others = (tag: string) => (rules[tag] ?? []).filter((entry) => !isNamed(entry));
  return Object.fromEntries(tags.map((tag) => [tag, [...root, ...others(tag)]]));
}

/**
 * Validated section properties, on the wrapper only. Values are literal text, escaped when serialized, so the
 * attribute names are the allow-list.
 */
export function sectionAllowances(sectionAttributes: readonly string[]): Array<string | [string, RegExp]> {
  return ['data-section', ['id', OPTION_ID_PATTERN], ...sectionAttributes];
}

/**
 * Field kinds of site blocks (field-kinds.ts; docs/contracts/content-components.md §4.7): on a site page
 * (`blocks-v2`, `blocks-v3`), `data-field-kind` on each tag with the kinds of the table, fixed values only, and
 * `data-item` on the items of an `items` field. Any other page, also one with references or data links, gets
 * `rules` unchanged. Returns new rules; `rules` is not changed.
 */
export function withFieldKindAllowances(rules: AttributeRules, sitePage: boolean): AttributeRules {
  if (!sitePage) return rules;
  const out: AttributeRules = { ...rules };
  for (const [tag, kinds] of fieldKindsByTag()) out[tag] = [...(out[tag] ?? []), ['dataFieldKind', ...kinds]];
  out[ITEM_TAG] = [...(out[ITEM_TAG] ?? []), 'dataItem'];
  return out;
}
