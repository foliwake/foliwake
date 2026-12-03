// `drive to-docs`: the layout of a lesson document (the light form of the first pilot). The
// Docs form of a block: a two-column table, a merged caption row `Вопрос (directions)` (small, grey, a rule under
// it), a heading line for the heading field, merged label-then-value rows, answer rows `text | ☑ / ☐`, a light
// background and a left accent bar on every row, no inner lines; every slide but the first on a new page; no ID is
// written anywhere (they are named ranges, stamped after the upload, recorded in `ids`); an empty
// paragraph after each block. The Word file: gridSpan, shading, per-cell borders, fixed widths,
// run size / colour, pageBreakBefore, and every picture at most 320 × 260 px. The page each lesson compiles to is
// pinned by docs-to-docs.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

import sharp from 'sharp';

import { parsePack } from '../../dist/content/pack.js';
import { docxImage, docxOf } from '../../dist/sources/docs-migration/docx-writer.js';
import { lessonDocument } from '../../dist/sources/docs-migration/lesson-model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const text = await readFile(path.join(here, 'fixtures', 'docs-lessons', 'garden_tools.ru.md'), 'utf8');
const packText = await readFile(path.join(here, '..', 'plugins', 'google-docs', 'fixtures', 'lesson-blocks.json'), 'utf8');
const { pack } = parsePack(packText);
const model = lessonDocument(text, pack, 'ru');
const body = model.document.tabs[0].documentTab.body.content;

const textOf = (paragraph) => paragraph.paragraph.elements.map((e) => e.textRun?.content ?? '').join('').trim();
const tables = body.filter((e) => 'table' in e);
const rowsOf = (table) => table.table.tableRows.map((row) => row.tableCells);
const captionOf = (table) => textOf(rowsOf(table)[0][0].content[0]);

test('the Docs form: a caption row naming the block by its label, then (word); a rule under it', () => {
  assert.deepEqual(model.problems, []);
  assert.ok(tables.every((t) => t.table.columns === 2));
  assert.deepEqual(tables[0].table.tableStyle.tableColumnProperties.map((c) => c.width.magnitude), [411, 40]);
  const firstRows = tables.map((t) => rowsOf(t)[0]);
  assert.ok(firstRows.every((cells) => cells.length === 2 && cells[0].tableCellStyle.columnSpan === 2), 'merged as Docs lists it');
  const captions = tables.map(captionOf);
  for (const caption of ['Сцена (garden-tools/T1-up)', 'Вопрос', 'Вопрос (directions)', 'Цели урока']) assert.ok(captions.includes(caption), caption);
  const style = rowsOf(tables[0])[0][0].content[0].paragraph.paragraphStyle;
  assert.ok(style.borderBottom.width.magnitude > 0);
});

test('the Docs form: a heading line, labels above values, answer rows text | mark (their IDs recorded, not written)', () => {
  const question = tables.find((t) => captionOf(t) === 'Вопрос');
  const rows = rowsOf(question);
  assert.equal(rows[1][0].content[0].paragraph.paragraphStyle.namedStyleType, 'HEADING_3');
  assert.equal(textOf(rows[1][0].content[0]), 'Вы стоите у развилки дорожек. Можно начинать движение?');
  const labelRun = rows[2][0].content[0].paragraph.elements[0].textRun;
  assert.equal(labelRun.content, 'Варианты ответа\n');
  assert.equal(labelRun.textStyle.fontSize.magnitude, 9);
  const answers = rows.slice(3, 5).map((cells) => cells.map((c) => textOf(c.content[0])));
  assert.deepEqual(answers, [['Да', '☐'], ['Нет', '☑']]);
  assert.ok(model.ids.some((w, i) => w.kind === 'opt' && w.id === 'a1' && model.ids[i + 1]?.id === 'a2'));
  assert.deepEqual(rows[5][0].content.map(textOf), ['Почему так', 'Нет. Пока планка поднята, начинать движение нельзя.']);
});

test('the Docs form: a block reads as one block (light background, left bar on the first column only, no inner lines)', () => {
  for (const table of tables) {
    for (const cells of rowsOf(table)) {
      const [first, ...others] = cells;
      assert.ok(first.tableCellStyle.backgroundColor);
      assert.ok(first.tableCellStyle.borderLeft.width.magnitude > 0, 'the accent bar');
      for (const side of ['borderTop', 'borderBottom', 'borderRight']) assert.equal(first.tableCellStyle[side].width.magnitude, 0);
      for (const other of others) assert.equal(other.tableCellStyle.borderLeft.width.magnitude, 0);
    }
  }
});

test('the Docs form: each slide after the first on a new page, no {#id} anywhere; an empty paragraph after a block', () => {
  const slides = body.filter((e) => e.paragraph?.paragraphStyle.namedStyleType === 'HEADING_2');
  assert.equal(slides[0].paragraph.paragraphStyle.pageBreakBefore, undefined);
  assert.ok(slides.slice(1).every((s) => s.paragraph.paragraphStyle.pageBreakBefore === true));
  assert.deepEqual(slides[0].paragraph.elements.map((e) => e.textRun.content), ['Как понять садовый указатель\n']);
  assert.doesNotMatch(JSON.stringify(body), /\{#/);
  const slideIds = model.ids.filter((w) => w.kind === 'slide').map((w) => w.id);
  assert.equal(slideIds.length, slides.length);
  assert.equal(slideIds[0], 'intro');
  for (const [i, element] of body.entries()) {
    if ('table' in element) assert.equal(textOf(body[i + 1]), '', `an empty paragraph after table ${i}`);
  }
});

test('the Word file: merged caption, shading, accent bar, fixed widths, small grey runs, page breaks, pictures in the box', async () => {
  const big = await sharp({ create: { width: 1086, height: 1448, channels: 3, background: '#88aa44' } }).png().toBuffer();
  const prepared = await docxImage(big);
  const images = new Map(model.images.map((image) => [image.objectId, prepared]));
  const xml = documentXml(await docxOf(model.document, images));
  assert.ok(xml.includes('<w:gridSpan w:val="2"/>'));
  assert.match(xml, /<w:shd [^>]*w:fill="F7F9FC"/);
  assert.match(xml, /<w:left [^>]*w:color="9FB6D3"/);
  assert.match(xml, /<w:tblLayout w:type="fixed"\/>/);
  assert.match(xml, /<w:color w:val="657582"\/><w:sz w:val="18"\/>/);
  assert.ok(xml.includes('☑') && xml.includes('☐'));
  assert.equal((xml.match(/<w:pageBreakBefore\/>/g) ?? []).length, (text.match(/^## .*\{#/gm) ?? []).length - 1);
  const extents = [...xml.matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"\/>/g)].map((m) => [Number(m[1]) / 9525, Number(m[2]) / 9525]);
  assert.equal(extents.length, model.images.length);
  assert.ok(extents.every(([w, h]) => w <= 320 && h <= 260), JSON.stringify(extents));
  const inCells = [...xml.matchAll(/<w:tc>.*?<\/w:tc>/gs)].flatMap((m) => [...m[0].matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"\/>/g)]);
  assert.ok(inCells.length > 0 && inCells.every((m) => Number(m[1]) <= 320 * 9525 && Number(m[2]) <= 260 * 9525), 'pictures in block cells too');
  const rows = [...xml.matchAll(/<w:tr>.*?<\/w:tr>/gs)].map((m) => m[0]);
  assert.ok(rows.every((row) => (row.match(/<w:tc>/g) ?? []).length <= 2), 'covered cells are not written');
});

/** word/document.xml of a Word file. */
const documentXml = (bytes) => zipEntry(bytes, 'word/document.xml');

/** One entry of a zip (a Word file): the central directory names each entry's offset. */
function zipEntry(bytes, wanted) {
  const buffer = Buffer.from(bytes);
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = buffer.readUInt32LE(end + 16);
  for (let n = buffer.readUInt16LE(end + 10); n > 0; n -= 1) {
    const nameLength = buffer.readUInt16LE(at + 28);
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString();
    const local = buffer.readUInt32LE(at + 42);
    if (name === wanted) {
      const size = buffer.readUInt32LE(at + 20);
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(start, start + size);
      return (buffer.readUInt16LE(at + 10) === 8 ? inflateRawSync(data) : data).toString('utf8');
    }
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  throw new Error(`no ${wanted}`);
}

test('the Word file: Arial 11 pt at 1.3 lines with space after; air around headings; padded blocks', async () => {
  const bytes = await docxOf(model.document, new Map(model.images.map((image) => [image.objectId, { bytes: new Uint8Array(), type: 'png', width: 1, height: 1 }])));
  const styles = zipEntry(bytes, 'word/styles.xml');
  const defaults = /<w:docDefaults>.*?<\/w:docDefaults>/s.exec(styles)[0];
  assert.match(defaults, /w:ascii="Arial"/);
  assert.match(defaults, /<w:sz w:val="22"\/>/);
  assert.match(defaults, /w:line="312"/);
  assert.match(defaults, /w:after="200"/);
  const heading2 = /<w:style [^>]*w:styleId="Heading2".*?<\/w:style>/s.exec(styles)[0];
  assert.match(heading2, /w:before="440"/);
  assert.match(heading2, /w:ascii="Arial"/);
  const subtitle = /<w:style [^>]*w:styleId="Subtitle".*?<\/w:style>/s.exec(styles)[0];
  assert.match(subtitle, /w:after="480"/);
  const xml = documentXml(bytes);
  assert.match(xml, /<w:tcMar><w:top w:type="dxa" w:w="200"\/><w:left w:type="dxa" w:w="240"\/>/, 'padding above the first row, 12 pt after the bar');
  assert.match(xml, /<w:spacing w:after="120"\/><\/w:pPr><w:r><w:rPr>(?:(?!<\/w:p>).)*?<w:t xml:space="preserve">Картинки<\/w:t>/s, 'space under a label');
});
