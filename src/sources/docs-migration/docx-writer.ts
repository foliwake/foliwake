// The Docs form of a lesson (docs-json.ts) as a Word file that Google Drive converts into a Google Docs document
// on upload: Title, Subtitle and Heading styles by their Word names, bulleted and numbered lists (three levels),
// two-column tables, runs in bold / italic / Courier New (code), soft line breaks, links, and the images inserted
// with their alt text (the image's description, which Docs keeps). Layout (layout.ts) uses simple properties Google
// imports: run size and colour, cell shading and per-cell borders, merged cells, fixed column widths, a bottom
// border and space below a paragraph, "page break before". Uses the `docx` package (MIT).
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableBorders,
  TableCell,
  TableRow,
  TableLayoutType,
  TextRun,
  WidthType,
} from 'docx';
import sharp from 'sharp';

import { BULLETS, type DocsBorder, type DocsCell, type DocsDocument, type DocsElement, type DocsParagraph } from './docs-json.js';
import { type DocsCellStyle, type DocsParagraphStyle, type DocsRun, type DocsTable, type Points, hexOf } from './docs-json.js';

/** An image the document inserts: its bytes (png, jpg or gif: what Word files carry). */
export interface DocxImage {
  bytes: Uint8Array;
  type: 'png' | 'jpg' | 'gif';
  width: number;
  height: number;
}

// Display size in the document only (the site's images are responsive and keep their full bytes):
// a picture fits a box of about half the text width so a slide stays readable while editing.
const MAX_WIDTH = 320;
const MAX_HEIGHT = 260;
const HEADINGS: Record<string, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
  TITLE: HeadingLevel.TITLE,
  HEADING_1: HeadingLevel.HEADING_1,
  HEADING_2: HeadingLevel.HEADING_2,
  HEADING_3: HeadingLevel.HEADING_3,
  HEADING_4: HeadingLevel.HEADING_4,
  HEADING_5: HeadingLevel.HEADING_5,
  HEADING_6: HeadingLevel.HEADING_6,
};
const MONOSPACE = 'Courier New';

/** Size and type of an image file for the Word file (null: a type Word files cannot carry). */
export async function docxImage(bytes: Uint8Array): Promise<DocxImage | null> {
  const meta = await sharp(bytes).metadata();
  const type = meta.format === 'png' ? 'png' : meta.format === 'jpeg' ? 'jpg' : meta.format === 'gif' ? 'gif' : null;
  if (type === null || !meta.width || !meta.height) return null;
  const scale = Math.min(1, MAX_WIDTH / meta.width, MAX_HEIGHT / meta.height);
  return { bytes, type, width: Math.round(meta.width * scale), height: Math.round(meta.height * scale) };
}

/** The Word file of a document; `images`: inline object ID → image. */
export async function docxOf(document: DocsDocument, images: ReadonlyMap<string, DocxImage>): Promise<Uint8Array> {
  const tab = document.tabs[0]?.documentTab;
  const objects = tab?.inlineObjects ?? {};
  const children = (tab?.body.content ?? []).map((element) => elementOf(element, objects, images));
  const doc = new Document({
    styles: wordStyles(),
    numbering: { config: [numbering('bullets', LevelFormat.BULLET, '•'), numbering('numbers', LevelFormat.DECIMAL, '%1.')] },
    sections: [{ children }],
  });
  return new Uint8Array(await Packer.toBuffer(doc));
}

// The document's type and rhythm ("text looks tight"): Arial (Google Docs has it) everywhere,
// body 11 pt at 1.3 line spacing with 10 pt after a paragraph, air around headings and after the Title block.
// Sizes in half-points, spacing in twips (1 pt = 20), line spacing in 240ths.
const FONT = 'Arial';
const TEXT = '1F2933';
const BODY = { line: 312, after: 200 };

/** The named styles: Normal, Title, Subtitle, headings, list items. */
function wordStyles() {
  const heading = (size: number, before: number, after: number) => ({
    run: { font: FONT, size, bold: true, color: TEXT },
    paragraph: { spacing: { before, after, line: 276 }, keepNext: true },
  });
  return {
    default: {
      document: { run: { font: FONT, size: 22, color: TEXT }, paragraph: { spacing: BODY } },
      title: { run: { font: FONT, size: 52, bold: true, color: TEXT }, paragraph: { spacing: { after: 120, line: 276 } } },
      heading1: heading(36, 480, 160),
      heading2: heading(32, 440, 160),
      heading3: heading(26, 120, 120),
      heading4: heading(24, 240, 120),
      listParagraph: { paragraph: { spacing: { after: 80, line: 312 } } },
    },
    paragraphStyles: [
      // Normal too, not only the document defaults: some importers read the style, not docDefaults.
      { id: 'Normal', name: 'Normal', quickFormat: true, run: { font: FONT, size: 22, color: TEXT }, paragraph: { spacing: BODY } },
      { id: 'Subtitle', name: 'Subtitle', basedOn: 'Normal', next: 'Normal', run: { font: FONT, size: 28, color: '5F6B7A' }, paragraph: { spacing: { after: 480, line: 312 } } },
    ],
  };
}

function numbering(reference: string, format: (typeof LevelFormat)[keyof typeof LevelFormat], text: string) {
  const levels = [0, 1, 2].map((level) => ({
    level,
    format,
    text: format === LevelFormat.DECIMAL ? `%${level + 1}.` : text,
    alignment: AlignmentType.LEFT,
    style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
  }));
  return { reference, levels };
}

type Objects = DocsDocument['tabs'][number]['documentTab']['inlineObjects'];

function elementOf(element: DocsElement, objects: Objects, images: ReadonlyMap<string, DocxImage>): Paragraph | Table {
  if ('table' in element) return tableOf(element, objects, images);
  return paragraphOf(element, objects, images);
}

/**
 * A table with fixed column widths (twips): a picture fits its column instead of being shrunk by autofit. A merged
 * cell is one Word cell spanning columns (the cells Docs lists after it are left out); borders are per cell.
 */
function tableOf(element: DocsTable, objects: Objects, images: ReadonlyMap<string, DocxImage>): Table {
  const widths = (element.table.tableStyle?.tableColumnProperties ?? []).map((c) => Math.round(c.width.magnitude * 20));
  const rows = element.table.tableRows.map((row) => new TableRow({ children: rowCells(row.tableCells, widths, objects, images), cantSplit: true }));
  if (widths.length === 0) return new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } });
  const total = widths.reduce((a, b) => a + b, 0);
  const borders = TableBorders.NONE;
  return new Table({ rows, columnWidths: widths, layout: TableLayoutType.FIXED, width: { size: total, type: WidthType.DXA }, borders });
}

function rowCells(cells: DocsCell[], widths: number[], objects: Objects, images: ReadonlyMap<string, DocxImage>): TableCell[] {
  const out: TableCell[] = [];
  for (let column = 0, i = 0; i < cells.length && (widths.length === 0 || column < widths.length); i += 1) {
    const cell = cells[i] as DocsCell;
    const span = Math.max(1, cell.tableCellStyle?.columnSpan ?? 1);
    out.push(tableCellOf(cell, widths.slice(column, column + span), objects, images));
    column += span;
    i += span - 1;
  }
  return out;
}

function tableCellOf(cell: DocsCell, widths: number[], objects: Objects, images: ReadonlyMap<string, DocxImage>): TableCell {
  const style = cell.tableCellStyle ?? {};
  const background = style.backgroundColor?.color.rgbColor;
  const sides = { left: style.borderLeft, right: style.borderRight, top: style.borderTop, bottom: style.borderBottom };
  const borders = Object.fromEntries(Object.entries(sides).filter(([, b]) => b !== undefined).map(([side, b]) => [side, borderOf(b as DocsBorder)]));
  return new TableCell({
    children: cell.content.map((p) => paragraphOf(p, objects, images)),
    ...(widths.length > 0 ? { width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA } } : {}),
    ...((style.columnSpan ?? 1) > 1 ? { columnSpan: style.columnSpan } : {}),
    ...(background ? { shading: { fill: hexOf(background), type: ShadingType.CLEAR, color: 'auto' } } : {}),
    ...(Object.keys(borders).length > 0 ? { borders } : {}),
    ...marginsOf(style),
  });
}

/** Cell padding (points) as Word cell margins (twips); none given: Word's own. */
function marginsOf(style: DocsCellStyle) {
  const twips = (p: Points | undefined) => Math.round((p?.magnitude ?? 0) * 20);
  if (!style.paddingTop && !style.paddingBottom && !style.paddingLeft && !style.paddingRight) return {};
  const margins = { top: twips(style.paddingTop), bottom: twips(style.paddingBottom), left: twips(style.paddingLeft), right: twips(style.paddingRight) };
  return { margins };
}

/** A Docs border as a Word border (eighths of a point); width 0: none. */
function borderOf(border: DocsBorder) {
  const size = Math.round(border.width.magnitude * 8);
  if (size === 0) return { style: BorderStyle.NONE, size: 0, color: 'auto' };
  return { style: BorderStyle.SINGLE, size, color: hexOf(border.color.color.rgbColor) };
}

function paragraphOf(element: DocsParagraph, objects: Objects, images: ReadonlyMap<string, DocxImage>): Paragraph {
  const { paragraphStyle, bullet, elements } = element.paragraph;
  const style = paragraphStyle.namedStyleType;
  const children = elements.flatMap((run) => runsOf(run, objects, images));
  const list = { reference: bullet?.listId === BULLETS ? 'bullets' : 'numbers', level: bullet?.nestingLevel ?? 0 };
  const numberingOf = bullet ? { numbering: list, spacing: { after: 80, line: 312 } } : {};
  const heading = HEADINGS[style];
  const layout = paragraphLayout(paragraphStyle);
  if (heading) return new Paragraph({ heading, children, ...numberingOf, ...layout });
  if (style === 'SUBTITLE') return new Paragraph({ style: 'Subtitle', children });
  return new Paragraph({ children, ...numberingOf, ...layout });
}

/** Page break before, a rule under the paragraph, space below, the indent of a quote (twips). */
function paragraphLayout(style: DocsParagraphStyle) {
  return {
    ...(style.pageBreakBefore === true ? { pageBreakBefore: true } : {}),
    ...(style.borderBottom ? { border: { bottom: { ...borderOf(style.borderBottom), space: 2 } } } : {}),
    ...(style.spaceBelow ? { spacing: { after: Math.round(style.spaceBelow.magnitude * 20) } } : {}),
    ...(style.indentStart ? { indent: { left: Math.round(style.indentStart.magnitude * 20) } } : {}),
  };
}

function runsOf(run: DocsRun, objects: Objects, images: ReadonlyMap<string, DocxImage>): Array<TextRun | ImageRun | ExternalHyperlink> {
  if ('inlineObjectElement' in run) {
    const id = run.inlineObjectElement.inlineObjectId;
    const image = images.get(id);
    if (!image) return [];
    const alt = objects[id]?.inlineObjectProperties.embeddedObject.description ?? '';
    const transformation = { width: image.width, height: image.height };
    return [new ImageRun({ type: image.type, data: image.bytes, transformation, altText: { description: alt, title: alt, name: alt } })];
  }
  const { content, textStyle } = run.textRun;
  const text = content.replace(/\n$/, '');
  if (text === '') return [];
  const style = { bold: textStyle.bold === true, italics: textStyle.italic === true, ...(textStyle.weightedFontFamily ? { font: MONOSPACE } : {}), ...layoutOf(textStyle) };
  const parts = text.split('\u000b').map((part, i) => new TextRun({ text: part, ...style, ...(i > 0 ? { break: 1 } : {}) }));
  const link = (textStyle.link as { url?: string } | undefined)?.url;
  return link ? [new ExternalHyperlink({ link, children: parts })] : parts;
}

/** Font size (half-points) and colour of a run. */
function layoutOf(textStyle: Record<string, unknown>): { size?: number; color?: string } {
  const size = (textStyle.fontSize as { magnitude?: number } | undefined)?.magnitude;
  const rgb = (textStyle.foregroundColor as { color?: { rgbColor?: Parameters<typeof hexOf>[0] } } | undefined)?.color?.rgbColor;
  return { ...(size ? { size: size * 2 } : {}), ...(rgb ? { color: hexOf(rgb) } : {}) };
}
