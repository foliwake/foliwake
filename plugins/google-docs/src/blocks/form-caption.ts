// The caption of a block form (form-table.ts): the first row names the block by its name or label and then its
// variant or argument, in parentheses or after a middle dot. Sidekick's edit link («✎») in the caption is read
// as if it were not there (edit-link.ts). Pure.
import type { BlockDefinition } from './block-table.js';
import { captionText } from './edit-link.js';

const NO_DEFINITIONS = 'This document has a block table, but the site gives no block definitions to read it with.';

/** Whether a Docs structural element is a paragraph that holds an inline image. */
export const hasImage = (element: any): boolean =>
  (element?.paragraph?.elements ?? []).some((pe: any) => pe?.inlineObjectElement);

/**
 * The caption of a form: the first paragraph of its first cell with text or an image, Sidekick's edit link not
 * counted as text (a cell whose first line is the link alone is read from its next line).
 */
export function captionOfCell(cell: any): string {
  const content: any[] = Array.isArray(cell?.content) ? cell.content : [];
  const hasText = (e: any) => e?.paragraph && captionText(e.paragraph) !== '';
  const first = content.find((e: any) => hasText(e) || hasImage(e));
  return captionText(first?.paragraph);
}

/**
 * The block and word a caption names: the whole caption, else before ` · ` / `(…)`.
 *
 * The block is named by its name or its label in any language of the site's definition (case and spacing
 * ignored), then its variant or argument as after `:::name`, in parentheses or after a middle dot:
 * `Вопрос (directions)`, `Вопрос · directions`, `Сцена (garden-tools/T1-up)`. A variant may also be its label
 * in any language: `Вопрос (лампы теплицы)` (block-variants.ts). A label two blocks share is an error: write
 * the block's name.
 */
export function captionOf(
  blocks: ReadonlyMap<string, BlockDefinition> | null,
  caption: string,
): { definition: BlockDefinition; word: string } | { problem: string } {
  if (blocks === null) return { problem: NO_DEFINITIONS };
  const tries = [[caption, ''], ...splitsOf(caption)];
  for (const [name, word] of tries) {
    const found = blocksNamed(blocks, name ?? '');
    if (found.length > 1) {
      const names = found.map((b) => b.name).join(', ');
      return { problem: `"${name}" names more than one block (${names}); write the block's name.` };
    }
    if (found.length === 1) return { definition: found[0] as BlockDefinition, word: word ?? '' };
  }
  const known = [...blocks.keys()].sort().join(', ');
  return { problem: `"${caption}" names no block of the site (its blocks: ${known}).` };
}

/**
 * Every split of a caption into block and word: at a ` · `, or at a `(` whose `)` ends the caption. The longest
 * block part comes first, so a block label that itself holds ` · ` or parentheses (`Note (teacher) (takeaway)`)
 * keeps them, whatever the word (a variant's label may have several words).
 */
function splitsOf(caption: string): Array<[string, string]> {
  const splits: Array<[string, string]> = [];
  for (let at = caption.length - 1; at > 0; at -= 1) {
    const split = splitAt(caption, at);
    if (split !== null && split[0] !== '' && split[1] !== '') splits.push(split);
  }
  return splits;
}

/** The caption split at one character, when it is a delimiter. */
function splitAt(caption: string, at: number): [string, string] | null {
  const name = caption.slice(0, at).trim();
  if (caption[at] === '·') return [name, caption.slice(at + 1).trim()];
  if (caption[at] !== '(' || !caption.endsWith(')')) return null;
  return [name, caption.slice(at + 1, -1).trim()];
}

function blocksNamed(blocks: ReadonlyMap<string, BlockDefinition>, text: string): BlockDefinition[] {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const wanted = norm(text);
  return [...blocks.values()].filter((b) => [b.name, ...Object.values(b.labels)].some((n) => norm(n) === wanted));
}
