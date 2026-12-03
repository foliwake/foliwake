// A Google Docs document as documents.get answers it (Docs API v1, one tab), built element by element: what
// `foliwake drive to-docs` writes a Markdown lesson as, before it becomes a DOCX file (docx-writer.ts) and, read
// back through the google-docs converter, the Markdown it is checked against (compare.ts). Only the parts the
// converter reads: paragraphs with named styles, text runs with bold / italic / monospace / links, bullets,
// tables (merged cells as Docs lists them: the first cell with its columnSpan, then the cells it covers) and
// inline images with alt text. Layout the converter ignores (font size and colour, cell shading and borders,
// column widths, a rule under a paragraph, a page break before it) is kept in Docs API form too, so the Word
// file shows it and the local check reads the same shape Google answers.

export interface DocsRunStyle {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  link?: string;
  /** font size in points (layout only) */
  size?: number;
  /** text colour, `RRGGBB` (layout only) */
  color?: string;
}

export interface DocsTextRun {
  textRun: { content: string; textStyle: Record<string, unknown> };
}

export interface DocsImageRun {
  inlineObjectElement: { inlineObjectId: string };
}

export type DocsRun = DocsTextRun | DocsImageRun;

/** Where a structural element is in the document (Docs counts UTF-16 units; see indexed()). */
export interface DocsIndexes {
  startIndex?: number;
  endIndex?: number;
}

export interface DocsParagraph extends DocsIndexes {
  paragraph: {
    elements: DocsRun[];
    paragraphStyle: DocsParagraphStyle;
    bullet?: { listId: string; nestingLevel: number };
  };
}

export interface DocsParagraphStyle {
  namedStyleType: string;
  pageBreakBefore?: boolean;
  /** a thin rule under the paragraph */
  borderBottom?: DocsBorder;
  spaceBelow?: Points;
  /** the indent from the start margin of every line, and of the first line (a quote: both 36 pt) */
  indentStart?: Points;
  indentFirstLine?: Points;
  /** the heading's own ID (`h.xxxx`), which Docs gives every heading; the local check stands in for Google's */
  headingId?: string;
}

export interface Points {
  magnitude: number;
  unit: 'PT';
}

export interface DocsColor {
  color: { rgbColor: RgbColor };
}

export interface DocsBorder {
  color: DocsColor;
  width: Points;
  dashStyle: 'SOLID';
}

export interface DocsCellStyle {
  /** the number of columns the cell spans (the cells it covers follow it, empty) */
  columnSpan?: number;
  backgroundColor?: DocsColor;
  borderLeft?: DocsBorder;
  borderRight?: DocsBorder;
  borderTop?: DocsBorder;
  borderBottom?: DocsBorder;
  paddingTop?: Points;
  paddingBottom?: Points;
  paddingLeft?: Points;
  paddingRight?: Points;
}

export interface DocsCell extends DocsIndexes {
  content: DocsParagraph[];
  tableCellStyle?: DocsCellStyle;
}

export interface DocsTable extends DocsIndexes {
  table: {
    rows: number;
    columns: number;
    tableRows: Array<{ tableCells: DocsCell[] } & DocsIndexes>;
    tableStyle?: { tableColumnProperties: Array<{ widthType: 'FIXED_WIDTH'; width: Points }> };
  };
}

export interface RgbColor {
  red: number;
  green: number;
  blue: number;
}

export type DocsElement = DocsParagraph | DocsTable;

export interface DocsInlineObject {
  objectId: string;
  inlineObjectProperties: { embeddedObject: { description: string; imageProperties: { contentUri: string } } };
}

/** A named range as documents.get gives it (DocumentTab.namedRanges: name → the ranges of that name). */
export interface DocsNamedRanges {
  name: string;
  namedRanges: Array<{ namedRangeId: string; name: string; ranges: Array<{ startIndex: number; endIndex: number; tabId?: string }> }>;
}

export interface DocsDocument {
  title: string;
  /** Google's revision of the document (a write may require it: WriteControl.requiredRevisionId) */
  revisionId?: string;
  tabs: Array<{
    tabProperties: { tabId: string; title: string };
    documentTab: {
      body: { content: DocsElement[] };
      inlineObjects: Record<string, DocsInlineObject>;
      lists: Record<string, unknown>;
      namedRanges?: Record<string, DocsNamedRanges>;
    };
  }>;
}

/** The list IDs of bulleted and numbered paragraphs. */
export const BULLETS = 'kix.bullets';
export const NUMBERS = 'kix.numbers';

const MONOSPACE = { fontFamily: 'Courier New', weight: 400 };

/** A text run; Docs ends a paragraph's last run with a line feed (added by paragraph()). */
export function textRun(content: string, style: DocsRunStyle = {}): DocsTextRun {
  const textStyle: Record<string, unknown> = {};
  if (style.bold) textStyle.bold = true;
  if (style.italic) textStyle.italic = true;
  if (style.code) textStyle.weightedFontFamily = MONOSPACE;
  if (style.link) textStyle.link = { url: style.link };
  if (style.size) textStyle.fontSize = { magnitude: style.size, unit: 'PT' };
  if (style.color) textStyle.foregroundColor = { color: { rgbColor: rgbOf(style.color) } };
  return { textRun: { content, textStyle } };
}

/** A paragraph of runs in a named style (NORMAL_TEXT, TITLE, SUBTITLE, HEADING_2 …), optionally a list item. */
export function paragraph(runs: DocsRun[], style = 'NORMAL_TEXT', bullet?: { listId: string; nestingLevel: number }): DocsParagraph {
  const elements = [...runs];
  const last = elements[elements.length - 1];
  if (last && 'textRun' in last) elements[elements.length - 1] = { textRun: { ...last.textRun, content: `${last.textRun.content}\n` } };
  else elements.push(textRun('\n'));
  return { paragraph: { elements, paragraphStyle: { namedStyleType: style }, ...(bullet ? { bullet } : {}) } };
}

/** The same paragraph with more paragraph style (a page break before it, a rule under it, space below). */
export function styled(element: DocsParagraph, style: Omit<DocsParagraphStyle, 'namedStyleType'>): DocsParagraph {
  const paragraphStyle = { ...element.paragraph.paragraphStyle, ...style };
  return { paragraph: { ...element.paragraph, paragraphStyle } };
}

/** The same paragraph, starting on a new page. */
export const onNewPage = (element: DocsParagraph): DocsParagraph => styled(element, { pageBreakBefore: true });

/** A border (`RRGGBB`, points); width 0: none. */
export function border(hex: string, width: number): DocsBorder {
  return { color: colorOf(hex), width: { magnitude: width, unit: 'PT' }, dashStyle: 'SOLID' };
}

/** A Docs colour of `RRGGBB`. */
export const colorOf = (hex: string): DocsColor => ({ color: { rgbColor: rgbOf(hex) } });

/** A cell of paragraphs, optionally styled. */
export function cell(content: DocsParagraph[], tableCellStyle?: DocsCellStyle): DocsCell {
  return tableCellStyle ? { content, tableCellStyle } : { content };
}

/**
 * A row of one cell spanning `columns` columns, as Docs lists it: the cell with its columnSpan, then the cells it
 * covers (empty; `coveredStyle`, else the same style).
 */
export function mergedRow(content: DocsParagraph[], columns: number, style: DocsCellStyle = {}, coveredStyle = style): DocsCell[] {
  const covered = Array.from({ length: columns - 1 }, () => cell([paragraph([])], coveredStyle));
  return [cell(content, { ...style, columnSpan: columns }), ...covered];
}

/** A table of rows of cells; `widths`: the column widths in points. */
export function table(rows: DocsCell[][], widths: readonly number[]): DocsTable {
  const tableRows = rows.map((tableCells) => ({ tableCells }));
  const tableColumnProperties = widths.map((magnitude) => ({ widthType: 'FIXED_WIDTH' as const, width: { magnitude, unit: 'PT' as const } }));
  return { table: { rows: rows.length, columns: widths.length, tableRows, tableStyle: { tableColumnProperties } } };
}

/** `RRGGBB` as a Docs colour (each channel 0–1). */
export function rgbOf(hex: string): RgbColor {
  const channel = (at: number) => Number.parseInt(hex.slice(at, at + 2), 16) / 255;
  return { red: channel(0), green: channel(2), blue: channel(4) };
}

/** A Docs colour as `RRGGBB`. */
export function hexOf(color: RgbColor): string {
  const channel = (value: number) => Math.round(value * 255).toString(16).padStart(2, '0').toUpperCase();
  return `${channel(color.red)}${channel(color.green)}${channel(color.blue)}`;
}

/** The document of one tab. */
export function documentOf(title: string, content: DocsElement[], inlineObjects: Record<string, DocsInlineObject>): DocsDocument {
  const nestingLevels = (glyph: Record<string, string>) => [glyph, glyph, glyph];
  const lists = {
    [BULLETS]: { listProperties: { nestingLevels: nestingLevels({ glyphSymbol: '●' }) } },
    [NUMBERS]: { listProperties: { nestingLevels: nestingLevels({ glyphType: 'DECIMAL' }) } },
  };
  const documentTab = { body: { content }, inlineObjects, lists };
  return { title, tabs: [{ tabProperties: { tabId: 't.0', title: 'Tab 1' }, documentTab }] };
}

/**
 * A copy of the document with the indexes Docs gives its elements: the body starts at 1 (after the section
 * break Google puts at 0), a paragraph spans its text in UTF-16 units (its line end included; an image is one
 * unit), and a table, each of its rows and each cell take one unit before their content, the table one more at
 * its end. Named ranges are placed by these indexes; the local check reads them as it reads Google's.
 */
export function indexed(document: DocsDocument): DocsDocument {
  const copy = structuredClone(document);
  for (const tab of copy.tabs) indexContent(tab.documentTab.body.content, 1);
  return copy;
}

function indexContent(content: DocsElement[], start: number): number {
  let at = start;
  for (const element of content) {
    element.startIndex = at;
    at = 'paragraph' in element ? at + paragraphLength(element) : indexTable(element, at);
    element.endIndex = at;
  }
  return at;
}

const paragraphLength = (element: DocsParagraph): number =>
  element.paragraph.elements.reduce((n, run) => n + ('textRun' in run ? run.textRun.content.length : 1), 0);

function indexTable(element: DocsTable, start: number): number {
  let at = start + 1;
  for (const row of element.table.tableRows) {
    row.startIndex = at;
    at += 1;
    for (const cell of row.tableCells) {
      cell.startIndex = at;
      at = indexContent(cell.content, at + 1);
      cell.endIndex = at;
    }
    row.endIndex = at;
  }
  return at + 1;
}
