// The variant word of a block (`:::name word`, site-blocks.ts) and the answers a variant needs (`variantIds` of a
// choices field, authoring-keys.ts): after a block is prepared, a warning for each such field whose answers are not
// exactly the variant's answer IDs, once each. The block still renders; the site decides what it shows then.
import type { Element } from 'hast';
import type { Nodes, Paragraph } from 'mdast';
import { type FieldAuthoring, idsInVariant } from './authoring-keys.js';
import type { PackBlock, PackField } from './pack.js';
import type { Issue } from './site-blocks.js';

/** A choices field as rendered (null: not given), and where to report it (its list, else the block's opener). */
export type RenderedAnswers = { list: Nodes; rendered: Element | null };

/** The warnings of one prepared block: each choices field, by name (a field left out has no answers). */
export function warnVariantAnswers(
  block: PackBlock,
  word: string,
  answers: ReadonlyMap<string, RenderedAnswers>,
  opener: Nodes,
  issue: Issue,
): void {
  for (const field of block.fields) {
    if (field.type !== 'choices') continue;
    warnVariantIds(block, field, word, answers.get(field.name) ?? { list: opener, rendered: null }, issue);
  }
}

/**
 * A warning when the answers of a variant that `variantIds` gives its answer ids are not exactly those ids, once
 * each (a field left out has none). The block still renders: what the site does then is the site's (a plain list).
 */
function warnVariantIds(block: PackBlock, field: PackField, word: string, given: RenderedAnswers, issue: Issue): void {
  const authoring = block.authoring.fields[field.name];
  const wanted = authoring?.variantIds?.[word];
  if (!wanted) return;
  const found = given.rendered === null ? [] : answerIdsOf(given.rendered);
  const missing = wanted.filter((id) => !found.includes(id));
  const extra = found.filter((id) => !wanted.includes(id));
  if (missing.length === 0 && extra.length === 0) return;
  const labelOf = idLabels(authoring, word);
  const opener = word === '' ? `:::${block.name}` : `:::${block.name} ${word}`;
  const needed = wanted.map((id) => `${labelOf(id) ?? id} {#${id}}`).join(', ');
  const message = `\`${opener}\` needs exactly these answers, once each: ${needed}. ${differenceOf(missing, extra)}`;
  issue('BLOCKS_VARIANT_IDS_MISMATCH', given.list, block.name, field.name, message, variantIdsFix(wanted, labelOf));
}

/** How to write the answers: by ID, and in a Google Docs form by label when every ID has one. */
function variantIdsFix(wanted: readonly string[], labelOf: (id: string) => string | null): string {
  const byId = `Write one answer per ID: ${wanted.map((id) => `{#${id}}`).join(', ')}.`;
  const labels = wanted.map(labelOf);
  if (labels.some((label) => label === null)) return byId;
  return `${byId} In a Google Docs form write the label as the answer, without an ID: ${labels.join(', ')}.`;
}

/** An answer id's label in a variant: the first language of its `idValues` label; null when it has none. */
function idLabels(authoring: FieldAuthoring | undefined, word: string): (id: string) => string | null {
  const known = idsInVariant(authoring?.idValues, word);
  return (id) => {
    const key = known.get(id);
    const label = key === undefined ? undefined : authoring?.idValues?.[key]?.label;
    return Object.values(label ?? {})[0] ?? null;
  };
}

/** The answer IDs of a rendered choices field, in order (an answer without one is "(none)"). */
function answerIdsOf(rendered: Element): string[] {
  const items = rendered.children.filter((child): child is Element => child.type === 'element');
  const idOf = (item: Element): string => {
    const id = item.properties.dataOptionId;
    return typeof id === 'string' ? id : '(none)';
  };
  return items.map(idOf);
}

/** "Missing: left. Not expected: a1." for the warning. */
function differenceOf(missing: readonly string[], extra: readonly string[]): string {
  const parts = [];
  if (missing.length > 0) parts.push(`Missing: ${missing.join(', ')}.`);
  if (extra.length > 0) parts.push(`Not expected: ${extra.join(', ')}.`);
  return parts.join(' ');
}

/** Whether the word after `:::name` is one the block takes (a variant, its argument, or none); else an issue. */
export function wordOk(block: PackBlock, word: string, at: Paragraph, issue: Issue): boolean {
  if (block.variants) {
    if (block.variants.has(word)) return true;
    issue(
      'BLOCKS_VARIANT_UNKNOWN',
      at,
      block.name,
      null,
      `\`:::${block.name}\` has no variant ${JSON.stringify(word)}.`,
      `Variants: ${[...block.variants.keys()].map((v) => (v ? `:::${block.name} ${v}` : `:::${block.name}`)).join(', ')}.`,
    );
    return false;
  }
  if (block.argument) {
    if (block.argument.pattern.test(word)) return true;
    issue(
      'BLOCKS_ARGUMENT_INVALID',
      at,
      block.name,
      block.argument.name,
      `\`:::${block.name}\` needs ${block.argument.name} after its name.`,
      null,
    );
    return false;
  }
  if (word === '') return true;
  issue(
    'BLOCKS_VARIANT_UNKNOWN',
    at,
    block.name,
    null,
    `\`:::${block.name}\` takes nothing after its name.`,
    `Write \`:::${block.name}\` alone on its line.`,
  );
  return false;
}
