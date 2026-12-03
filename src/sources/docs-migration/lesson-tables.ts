// Two things of a Markdown page outside blocks that Google Docs writes its own way:
//   - a GFM table is an ordinary Docs table: the first row is the header, a row shorter than the header gets empty
//     cells (the page shows them empty too), cells beyond the header's width are left out (the page leaves them
//     out too); column alignment (`:---:`) has no place in the document (a problem);
//   - a quote is its paragraphs indented from the margin (Format › Increase indent); the reader reads indented
//     paragraphs in a row as one quote, so two quotes in a row cannot be told apart (a problem).
import type { Blockquote, RootContent, Table } from 'mdast';

import { type DocsElement, type DocsParagraph, type DocsTable, type Points, cell, paragraph, styled, table } from './docs-json.js';
import { type InlineContext, lineOf, runsOf } from './lesson-inline.js';

/** The text width of an A4 page in points, shared by the columns of a table. */
const TEXT_WIDTH = 451;
/** How far a quote is indented (one Increase indent). */
export const QUOTE_INDENT: Points = { magnitude: 36, unit: 'PT' };

/** A GFM table as a Docs table of the header's width. */
export function docsTable(ctx: InlineContext, node: Table): DocsTable {
  if (node.align?.some((a) => a !== null)) ctx.problems.push(`${lineOf(node)}: a table column alignment (:---:) cannot be written in Google Docs`);
  const width = Math.max(1, node.children[0]?.children.length ?? 1);
  const rows = node.children.map((row) =>
    Array.from({ length: width }, (_, i) => {
      const content = row.children[i]?.children ?? [];
      return cell([paragraph(runsOf(ctx, content, true))]);
    }),
  );
  const column = Math.floor(TEXT_WIDTH / width);
  return table(rows, Array.from({ length: width }, () => column));
}

/** A quote as indented paragraphs; `next`: the node after it (a quote right after it would merge with it). */
export function quoteParagraphs(ctx: InlineContext, node: Blockquote, next: RootContent | undefined): DocsElement[] {
  if (next?.type === 'blockquote') ctx.problems.push(`${lineOf(next)}: two quotes in a row are one quote in Google Docs (put a paragraph between them, or join them)`);
  return node.children.flatMap((child): DocsParagraph[] => {
    if (child.type === 'paragraph') return [styled(paragraph(runsOf(ctx, child.children, true)), { indentStart: QUOTE_INDENT, indentFirstLine: QUOTE_INDENT })];
    ctx.problems.push(`${lineOf(child)}: a ${child.type} inside a quote cannot be written in Google Docs`);
    return [];
  });
}
