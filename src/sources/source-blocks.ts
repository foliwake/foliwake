// The block definitions a plugin receives with readPage (foliwake/plugin-api), built from the live code's block
// pack: names, labels, the argument or variants, and each field's type, level, labels, format, itemQuote, answer
// ID rule and known answer IDs (idValues: labels, aliases and the variants an ID is limited to by variantIds).
import { type FieldAuthoring, variantsOfValue } from '../content/authoring-keys.js';
import type { BlockPack, PackBlock, PackField } from '../content/pack.js';
import type { SourceBlock, SourceBlockField, SourceIdValue } from './plugin-api.js';

function idValuesOf(authoring: FieldAuthoring | undefined): Record<string, SourceIdValue> | null {
  if (!authoring?.idValues) return null;
  const out: Record<string, SourceIdValue> = {};
  for (const [id, value] of Object.entries(authoring.idValues))
    out[id] = {
      label: value.label ?? {},
      alias: value.alias ?? {},
      variants: variantsOfValue(id, value, authoring.variantIds),
    };
  return out;
}

function fieldOf(block: PackBlock, field: PackField): SourceBlockField {
  const authoring = block.authoring.fields[field.name];
  return {
    name: field.name,
    type: field.type,
    level: field.level,
    labels: authoring?.label ?? {},
    format: authoring?.format ?? null,
    itemQuote: field.itemQuote ?? null,
    ids: field.type === 'choices' ? field.ids : 'optional',
    idValues: idValuesOf(authoring),
  };
}

function blockOf(block: PackBlock): SourceBlock {
  return {
    name: block.name,
    labels: block.labels,
    argument: block.argument ? { name: block.argument.name } : null,
    variants: block.variants ? [...block.variants.keys()] : null,
    variantLabels: block.variants ? Object.fromEntries(block.variants) : null,
    fields: block.fields.map((field) => fieldOf(block, field)),
  };
}

/** The definitions a plugin receives with readPage; null without a usable pack. */
export function sourceBlocksOf(pack: BlockPack | null | undefined): SourceBlock[] | null {
  if (!pack) return null;
  return [...pack.blocks.values()].map(blockOf);
}
