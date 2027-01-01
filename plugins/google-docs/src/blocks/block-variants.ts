// The word after a block's name in a Google Docs block table or form: the block's variant (by name or by its
// label in any language, case and spacing ignored) or its argument (one word, as after `:::name`). A word that
// names no variant, or several, is an error that lists the block's variants and their labels. Pure.
import type { Origin } from 'foliwake/plugin-api';

import type { ReadContext } from './doc-model.js';
import type { BlockDefinition } from './block-table.js';

// Author text quoted in an error: at most this many characters. A whole cell could be 100 000 characters,
// and every message is read again by the redaction of temporary URLs.
const QUOTED_MAX = 200;

/** The mark of a closed block: a last word that begins with `{access`, as in an opening line of Markdown. */
const ACCESS_MARK = /(?:^|\s)\{access\S*\s*$/;

/** `text` in double quotes, cut to QUOTED_MAX characters (an ellipsis marks the cut). */
export const quoted = (text: string): string =>
  `"${text.length > QUOTED_MAX ? `${text.slice(0, QUOTED_MAX)}…` : text}"`;

/** A name or label as compared: lower case, spaces collapsed. */
const folded = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The variant a word names: a variant's name, else the variant whose label (any language) it is, case and spacing
 * ignored. A block with an argument takes one word as it is (argumentOf). Null when the word names no variant or
 * several, which is reported with the block's variants and their labels.
 */
export function variantOf(ctx: ReadContext, definition: BlockDefinition, word: string, at: Origin): string | null {
  if (ACCESS_MARK.test(word)) {
    const message = `${quoted(word)}: a block of a Google Docs document cannot be closed for some readers.`;
    ctx.issues.error(at, message, 'Remove `{access=…}`, or keep the page in Markdown.');
    return null;
  }
  if (definition.argument !== null) return argumentOf(ctx, definition, word, at);
  if (word === '') return word;
  const byName = definition.variants?.find((variant) => folded(variant) === folded(word));
  if (byName !== undefined) return byName;
  const byLabel = variantsLabelled(definition, word);
  if (byLabel.length === 1) return byLabel[0] as string;
  const fix = 'Write one of its variants, by name or label, after the block name.';
  ctx.issues.error(at, variantProblem(definition, word, byLabel), fix);
  return null;
}

/**
 * The argument of a block that takes one: a single word, as after `:::name` (the engine checks its pattern); null
 * for several words, which is reported.
 */
function argumentOf(ctx: ReadContext, definition: BlockDefinition, word: string, at: Origin): string | null {
  if (!/\s/.test(word)) return word;
  const message = `${quoted(word)} is not an argument of block "${definition.name}": an argument is one word.`;
  ctx.issues.error(at, message, `Write the argument without spaces, as after \`:::${definition.name}\`.`);
  return null;
}

/** The variants whose label (any language) is the word. */
function variantsLabelled(definition: BlockDefinition, word: string): string[] {
  const labels = definition.variantLabels ?? {};
  return (definition.variants ?? []).filter((variant) =>
    Object.values(labels[variant] ?? {}).some((label) => folded(label) === folded(word)),
  );
}

function variantProblem(definition: BlockDefinition, word: string, labelled: string[]): string {
  const block = `block "${definition.name}"`;
  if (labelled.length > 1) {
    return `${quoted(word)} is the label of several variants of ${block} (${labelled.join(', ')}).`;
  }
  if (!definition.variants) return `${quoted(word)} is not a variant of ${block} (it takes no word).`;
  return `${quoted(word)} is not a variant of ${block} (its variants: ${variantList(definition)}).`;
}

/** The variants with their labels: `multiple (несколько ответов / several answers)`. */
function variantList(definition: BlockDefinition): string {
  const labels = definition.variantLabels ?? {};
  const named = (variant: string) => {
    const texts = Object.values(labels[variant] ?? {});
    return texts.length === 0 ? variant : `${variant} (${texts.join(' / ')})`;
  };
  return (definition.variants ?? [])
    .filter((variant) => variant !== '')
    .map(named)
    .join(', ');
}
