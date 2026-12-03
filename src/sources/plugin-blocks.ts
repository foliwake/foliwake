// The site's block definitions as a content-source plugin receives them (ReadPageRequest.blocks): what a plugin
// needs to write a `:::name word` block from a structured source (a Google Docs block table), and no more. Built
// from the block pack of the live code (content/pack.ts) by the engine; the plugin never checks a block
// itself: the engine compiles the Markdown it returns against the same definitions. Declarations only, like
// plugin-api.ts; the engine builds the values in source-blocks.ts.

/** The engine's block field types (content/pack.ts FieldType). */
export type SourceBlockFieldType = 'text' | 'heading' | 'list' | 'choices' | 'quote' | 'image';

export interface SourceBlockField {
  name: string;
  type: SourceBlockFieldType;
  /** heading level 2–4 (heading fields), else null */
  level: number | null;
  /** language → label, from the definition (`{}` when it has none) */
  labels: Readonly<Record<string, string>>;
  /** the definition's `format` (authoring key), e.g. `code`: the value is written as inline code; null: none */
  format: string | null;
  /** choices: the field name of an answer's explanation (a quote under the answer); null: none */
  itemQuote: string | null;
  /** choices: whether answers carry IDs `{#id}` (the definition's `ids`); other fields: `optional` */
  ids: 'required' | 'optional' | 'forbidden';
  /**
   * choices: the answer IDs the block knows (the definition's `idValues`): ID → its labels (language → text) and
   * the ID it has in a variant (`alias`); null: none. A plugin may name an answer's ID by its text.
   */
  idValues: Readonly<Record<string, SourceIdValue>> | null;
}

export interface SourceIdValue {
  label: Readonly<Record<string, string>>;
  /** variant → the ID this value has in that variant */
  alias: Readonly<Record<string, string>>;
  /**
   * the variants this ID names answers in (the definition's `variantIds` lists it there); null: every variant.
   * Absent from engines before 2026-11-24: read it as null.
   */
  variants?: readonly string[] | null;
}

export interface SourceBlock {
  name: string;
  /** language → label of the block */
  labels: Readonly<Record<string, string>>;
  /** the block's argument (the word after its name); null when it has none */
  argument: { name: string } | null;
  /** the words allowed after the name (`""`: the bare form); null when the block has no variants */
  variants: readonly string[] | null;
  /**
   * variant → its label (language → text), so a plugin may accept a variant by its label; null when the block has
   * no variants. Absent from engines before 2026-11-24: read it as null.
   */
  variantLabels?: Readonly<Record<string, Readonly<Record<string, string>>>> | null;
  /** in the order of the definition: blocks-v3 binds content to fields by this order */
  fields: readonly SourceBlockField[];
}
