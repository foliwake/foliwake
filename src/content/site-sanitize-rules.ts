// Attribute rules the site sanitizer (render.ts) adds for block and section HTML, each from validated values only.
import type { Options as SanitizeSchema } from 'rehype-sanitize';
import { ITEM_TAG, fieldKindsByTag } from './field-kinds.js';
import { OPTION_ID_PATTERN } from './schemas.js';

type AttributeRules = NonNullable<SanitizeSchema['attributes']>;

/**
 * Validated section properties, on the wrapper only. Values are literal text, escaped when serialized, so the
 * attribute names are the allow-list.
 */
export function sectionAllowances(sectionAttributes: readonly string[]): Array<string | [string, RegExp]> {
  return ['data-section', ['id', OPTION_ID_PATTERN], ...sectionAttributes];
}

/**
 * Field kinds (field-kinds.ts, container blocks §5.4): `data-field-kind` on each tag with the kinds of the table,
 * fixed values only, and `data-item` on the items of an `items` field. Returns new rules; `rules` is not changed.
 */
export function withFieldKindAllowances(rules: AttributeRules): AttributeRules {
  const out: AttributeRules = { ...rules };
  for (const [tag, kinds] of fieldKindsByTag()) out[tag] = [...(out[tag] ?? []), ['dataFieldKind', ...kinds]];
  out[ITEM_TAG] = [...(out[ITEM_TAG] ?? []), 'dataItem'];
  return out;
}
