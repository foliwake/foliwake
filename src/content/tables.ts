// GFM pipe tables in page content (content-components.md §3.6): the parser
// extension, the author checks (ragged rows, empty tables, text that looks like
// a table but is not one) and the HTML shape. Tables inside `:::` blocks stay
// unsupported (blocks.ts, site-blocks.ts).

import type { Element, ElementContent, Properties } from 'hast';
import type { Paragraph, Table, TableCell } from 'mdast';
import type { Processor } from 'unified';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import type { SourcePosition } from '@foliwake/release-formats/yaml';

/**
 * remark plugin: GFM tables only (no strikethrough, autolinks, footnotes or task lists).
 * The same registration remark-gfm does, limited to the table extension.
 */
export function remarkTables(this: Processor): void {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(gfmTable());
  (data.fromMarkdownExtensions ??= []).push(gfmTableFromMarkdown());
}

// A delimiter row: cells of dashes with optional alignment colons.
// Written so that two runs of blanks never meet (`[ \t]*\|?[ \t]*` was quadratic on a long run of blanks):
// a pipe always stands between them. The same lines match.
export const TABLE_DELIMITER = /^[ \t]*(?:\|[ \t]*)?:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*[ \t]*(?:\|[ \t]*)?$/;

/** Whether paragraph source starts like a pipe table: a line with `|`, then a delimiter row. */
export function looksLikeTable(source: string): boolean {
  const lines = source.split(/\r\n|\n|\r/);
  return lines.length >= 2 && lines[0].includes('|') && TABLE_DELIMITER.test(lines[1]) && lines[1].includes('-');
}

/** One author problem of a table: a warning code, where and what. */
export interface TableIssue {
  code: 'CONTENT_TABLE_RAGGED' | 'CONTENT_TABLE_EMPTY' | 'CONTENT_TABLE_MALFORMED';
  position: SourcePosition;
  message: string;
  fix: string;
}

const startOf = (node: { position?: { start: { line: number; column: number } } }): SourcePosition => {
  if (!node.position) throw new TypeError('tables: the parser gave a node without a position');
  return { line: node.position.start.line, column: node.position.start.column };
};

const emptyCell = (): TableCell => ({ type: 'tableCell', children: [] });

const isEmptyCell = (cell: TableCell): boolean => cell.children.every((child) => child.type === 'text' && child.value.trim() === '');

/**
 * Checks one table and normalises it in place: every row gets as many cells as
 * the header (the delimiter row fixes the column count): missing cells are
 * added empty, extra cells are dropped. Each changed row is a warning, as is a
 * table with no body rows or with only empty cells.
 */
export function checkTable(table: Table): TableIssue[] {
  const issues: TableIssue[] = [];
  const columns = table.align?.length ?? table.children[0]?.children.length ?? 0;
  table.children.forEach((row, index) => {
    const count = row.children.length;
    if (count === columns) return;
    const where = index === 0 ? 'The header row' : `Row ${index}`;
    if (count < columns) {
      issues.push({
        code: 'CONTENT_TABLE_RAGGED',
        position: startOf(row),
        message: `${where} has ${count} of ${columns} cells; the missing cells are rendered empty.`,
        fix: `Give every row ${columns} cells: add \`|\` separators, or \`| |\` for an empty cell.`,
      });
      while (row.children.length < columns) row.children.push(emptyCell());
    } else {
      issues.push({
        code: 'CONTENT_TABLE_RAGGED',
        position: startOf(row.children[columns]),
        message: `${where} has ${count} cells but the table has ${columns} columns; the extra cells are not rendered.`,
        fix: `Remove the extra cells, or add a column to the header and the \`---\` row. Write \`\\|\` for a \`|\` inside a cell.`,
      });
      row.children.length = columns;
    }
  });
  const body = table.children.slice(1);
  if (body.length === 0 || table.children.every((row) => row.children.every(isEmptyCell))) {
    issues.push({
      code: 'CONTENT_TABLE_EMPTY',
      position: startOf(table),
      message: body.length === 0 ? 'The table has a header but no rows.' : 'Every cell of the table is empty.',
      fix: 'Add rows under the `---` line, or remove the table.',
    });
  }
  return issues;
}

/** A paragraph whose source looks like a table that GFM did not accept (header and `---` row disagree). */
export function malformedTableIssue(paragraph: Paragraph, source: string): TableIssue | null {
  if (!looksLikeTable(source)) return null;
  return {
    code: 'CONTENT_TABLE_MALFORMED',
    position: startOf(paragraph),
    message: 'This looks like a table, but the header and the `---` row have different numbers of cells; it is rendered as text.',
    fix: 'Give the `---` row one cell per header cell, for example `| --- | --- |` under `| A | B |`.',
  };
}

type Align = Table['align'] extends (infer A)[] | null | undefined ? A : never;

const element = (tagName: string, properties: Properties, children: ElementContent[]): Element => ({ type: 'element', tagName, properties, children });

// Block children separated by newlines, like mdast-util-to-hast does.
function lines(children: readonly ElementContent[]): ElementContent[] {
  const out: ElementContent[] = [{ type: 'text', value: '\n' }];
  for (const child of children) out.push(child, { type: 'text', value: '\n' });
  return out;
}

/**
 * The table HTML (§3.6): `<div data-table>` (the scroll container) around
 * `<table>`, the first row in `<thead>` as `<th scope="col">`, the rest in
 * `<tbody>` (absent with no body rows). Alignment is `data-align` with
 * `left`, `center` or `right` on every cell of that column, never `style`
 * or the obsolete `align`. `cell` renders the inline children of one cell.
 */
export function tableHast(table: Table, cell: (node: TableCell) => ElementContent[]): Element {
  const align: readonly Align[] = table.align ?? [];
  const rowOf = (index: number, tagName: 'th' | 'td'): Element => {
    const cells = table.children[index].children.map((node, column) => {
      const properties: Properties = {};
      if (tagName === 'th') properties.scope = 'col';
      const value = align[column];
      if (value) properties.dataAlign = value;
      return element(tagName, properties, cell(node));
    });
    return element('tr', {}, lines(cells));
  };
  const sections: Element[] = [];
  if (table.children.length > 0) sections.push(element('thead', {}, lines([rowOf(0, 'th')])));
  if (table.children.length > 1) sections.push(element('tbody', {}, lines(table.children.slice(1).map((_, index) => rowOf(index + 1, 'td')))));
  return element('div', { dataTable: true }, lines([element('table', {}, lines(sections))]));
}

/** The table issues of one parsed node (content/page.ts): a table's checks, or a paragraph that reads as a malformed table. */
export function tableIssues(node: Table | Paragraph, source: string): TableIssue[] {
  if (node.type === 'table') return checkTable(node);
  const issue = malformedTableIssue(node, source.slice(node.position?.start.offset, node.position?.end.offset));
  return issue ? [issue] : [];
}
