// Field kinds of site blocks (docs/contracts/content-components.md §4.7): a block field whose kind cannot be told
// from its tag writes the kind into its HTML as `data-field-kind`; fields of the six types of §4.7 carry no marker.
// The table below is the one place a kind is added. It says which element carries each kind, and the site
// sanitizer allows exactly those pairs on site pages (site-sanitize-rules.ts). The block kit decodes the same
// names (`fieldKinds`).
//
// Decoding only, for now: no block definition can use these kinds yet. The pack validator refuses their
// types (pack.ts), so no page renders them. A change that lets definitions use a kind adds its binder, its HTML
// and its build gate; structured content will add `entity` (on `dl`) and `collection` (on `table`) here.

/** Each field kind, with the tag of the element that carries it. */
export const FIELD_KIND_TAGS = Object.freeze({
  /** One group of items: `<div data-field data-field-kind="items">`, its items `<div data-item>`. */
  items: 'div',
  /** Free content: `<div data-field data-field-kind="content">`, the body's HTML inside. */
  content: 'div',
  /** One link: `<p data-field data-field-kind="link"><a href>…</a></p>`; occurrences of a repeated one unnamed. */
  link: 'p',
} as const);

export type FieldKind = keyof typeof FIELD_KIND_TAGS;

/** The tag of an item of an `items` field; it carries `data-item` (as `li`, `details` and `label` do). */
export const ITEM_TAG = 'div';

/** The field kinds by the tag that carries them, in the order of the table. */
export function fieldKindsByTag(): ReadonlyMap<string, readonly FieldKind[]> {
  const byTag = new Map<string, FieldKind[]>();
  for (const [kind, tag] of Object.entries(FIELD_KIND_TAGS) as Array<[FieldKind, string]>) {
    byTag.set(tag, [...(byTag.get(tag) ?? []), kind]);
  }
  return byTag;
}
