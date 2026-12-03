// `drive strip-ids` (like EDS, a slide's ID is the slug of its heading text; `{#id}` optional;
// no named ranges) on documents uploaded before: a real lesson (garden_tools/ru) in the old form (`{#id}`
// ending slide headings, answer rows `ID | answer | mark`) against a fake Docs API (docs-fake-api.js): a dry run
// writes nothing and lists the slide IDs that change; --apply deletes the visible IDs and the ID column in one
// batchUpdate, keeps the answer IDs the text would not give (typed), and the page is the same but for slide IDs;
// a rerun skips the document (ledger); any other change stops the run.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parsePack } from '../../dist/content/pack.js';
import { paragraph, textRun } from '../../dist/sources/docs-migration/docs-json.js';
import { lessonDocument } from '../../dist/sources/docs-migration/lesson-model.js';
import { brokenLink, slideIdsReplaced, stripIds } from '../../dist/sources/docs-migration/strip-ids.js';
import { stripSummaryLines } from '../../dist/sources/docs-migration/strip-report.js';
import { FakeDoc } from './docs-fake-api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packText = await readFile(
  path.join(here, '..', 'plugins', 'google-docs', 'fixtures', 'lesson-blocks.json'),
  'utf8',
);
const { pack } = parsePack(packText);
const lessonText = await readFile(path.join(here, 'fixtures', 'docs-lessons', 'garden_tools.ru.md'), 'utf8');

let root;
let codeRoot;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-strip-ids-test-'));
  codeRoot = path.join(root, 'code');
  for (const [name, definition] of Object.entries(JSON.parse(packText).blocks)) {
    await mkdir(path.join(codeRoot, 'components', name), { recursive: true });
    await writeFile(path.join(codeRoot, 'components', name, `${name}.json`), JSON.stringify(definition));
  }
  await writeFile(path.join(codeRoot, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
});
after(() => rm(root, { recursive: true, force: true }));

/** The lesson as `drive to-docs` wrote it before 2026-11-20: visible {#id} in slide headings, rows `ID | answer | mark`. */
function oldForm() {
  const model = lessonDocument(lessonText, pack, 'ru');
  const document = structuredClone(model.document);
  const wanted = [...model.ids];
  for (const element of document.tabs[0].documentTab.body.content) {
    if (element.paragraph?.paragraphStyle.namedStyleType === 'HEADING_2') {
      const { id } = wanted.shift();
      if (id === null) continue;
      delete element.paragraph.paragraphStyle.headingId;
      const runs = element.paragraph.elements;
      runs[runs.length - 1].textRun.content = runs[runs.length - 1].textRun.content.replace(/\n$/, '');
      runs.push(textRun(` {#${id}}\n`, { size: 8, color: '8C96A3' }));
    }
    if (!element.table) continue;
    element.table.columns = 3;
    element.table.tableStyle.tableColumnProperties.unshift({
      widthType: 'FIXED_WIDTH',
      width: { magnitude: 44, unit: 'PT' },
    });
    for (const row of element.table.tableRows) {
      const [first] = row.tableCells;
      if ((first.tableCellStyle?.columnSpan ?? 1) > 1) {
        first.tableCellStyle.columnSpan = 3;
        row.tableCells.push({ content: [paragraph([])], tableCellStyle: {} });
      } else {
        const { id } = wanted.shift();
        row.tableCells.unshift({
          content: [paragraph(id === null ? [] : [textRun(id, { size: 8 })])],
          tableCellStyle: {},
        });
      }
    }
  }
  return document;
}

/**
 * A fake Docs and Drive API holding documents by ID: documents.get / batchUpdate (docs-fake-api.js), and the Drive
 * calls the check on a copy makes (find or create its folder, copy a document, delete the copy). `writes()` counts
 * the batchUpdates of the documents themselves, `copyWrites()` those of the copies.
 */
function fakeDocs(documents, Doc = FakeDoc) {
  const docs = new Map(Object.entries(documents).map(([id, d]) => [id, new Doc(d)]));
  const copies = new Map();
  const deleted = [];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method });
    const drive = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files(?:\/([^/?]+))?(\/copy)?/.exec(url);
    if (drive) return driveAnswer(drive, method);
    const match = /^https:\/\/docs\.googleapis\.com\/v1\/documents\/([^?:]+)(:batchUpdate)?/.exec(url);
    const id = match && decodeURIComponent(match[1]);
    const doc = id && (docs.get(id) ?? copies.get(id));
    if (!doc) return new Response('not found', { status: 404 });
    return match[2] ? doc.batchUpdate(JSON.parse(init.body)) : Response.json(doc.json());
  };
  const driveAnswer = ([, id, copy], method) => {
    if (!id && method === 'GET') return Response.json({ files: [] });
    if (!id && method === 'POST') return Response.json({ id: 'folderChecks', mimeType: 'application/vnd.google-apps.folder' });
    if (copy) {
      const source = docs.get(id);
      const copyId = `copy${copies.size + 1}`;
      copies.set(copyId, new Doc(structuredClone(source.document)));
      return Response.json({ id: copyId });
    }
    if (method === 'DELETE') {
      deleted.push(id);
      copies.delete(id);
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  };
  const batchOf = (c) => /documents\/([^:]+):batchUpdate$/.exec(c.url)?.[1];
  return {
    docs,
    copies,
    deleted,
    calls,
    fetchImpl,
    writes: () => calls.filter((c) => docs.has(batchOf(c))).length,
    copyWrites: () => calls.filter((c) => batchOf(c)?.startsWith('copy')).length,
  };
}

/** The diagnostic a copy that came out otherwise leaves beside the ledger: what Google did vs the local model. */
async function checkDiagnostic(stopped, prompt) {
  const file = /\(details: (.+\.json)\)$/.exec(stopped)?.[1];
  assert.ok(file, stopped);
  assert.equal(path.dirname(file), path.join(root, 'strip-ids-diagnostics'));
  assert.match(path.basename(file), /^docA-\d{4}-\d\d-\d\dT[\d-]+Z\.json$/);
  const text = await readFile(file, 'utf8');
  assert.doesNotMatch(text, /ya29|Bearer|clientSecret/, 'document content only, no auth data');
  const diagnostic = JSON.parse(text);
  assert.match(diagnostic.line, /^its body, from line \d+: .*<strong>/);
  assert.deepEqual(diagnostic.requests.map((r) => r.order).slice(0, 3), [1, 2, 3]);
  const { element } = diagnostic;
  assert.ok(element.before.table && element.after.table && element.local.table, 'the whole table holding the change');
  assert.match(element.differsAt, /^table\.tableRows\[\d+\]\.tableCells\[0\]\.content\[0\]\.paragraph\.elements\[0\]\.textRun\.textStyle/);
  const text0 = (el) => JSON.stringify(el).includes(prompt.paragraph.elements[1].textRun.content);
  assert.ok(text0(element.before) && text0(element.after) && text0(element.local));
  const relations = diagnostic.nearby.map((n) => [n.relation, Object.keys(n.request)[0]]);
  assert.ok(relations.some(([r, k]) => r === 'touches' && k === 'deleteTableColumn'), JSON.stringify(relations));
  assert.ok(relations.some(([r]) => r === 'before') && relations.some(([r]) => r === 'after'));
}

/** The old form with the first question prompt (a Heading 3 in a merged cell) given a bold run in the middle. */
function withBoldPrompt() {
  const document = oldForm();
  const prompt = document.tabs[0].documentTab.body.content
    .flatMap((e) => e.table?.tableRows ?? [])
    .flatMap((r) => r.tableCells[0].content)
    .find((p) => p.paragraph?.paragraphStyle?.namedStyleType === 'HEADING_3');
  const [first] = prompt.paragraph.elements;
  const words = first.textRun.content.replace(/\n$/, '').split(' ');
  prompt.paragraph.elements = [
    textRun(`${words[0]} `),
    textRun(words.slice(1, 3).join(' '), { bold: true, italic: true }),
    textRun(` ${words.slice(3).join(' ')}\n`),
  ];
  return { document, prompt };
}

/**
 * Google as seen on a Drive check copy (2026-11-21): deleting a column drops bold and italic, true or false, from
 * the runs of the merged cells it moves (colour and size stay).
 */
class DroppingDoc extends FakeDoc {
  apply(request) {
    super.apply(request);
    if (!('deleteTableColumn' in request)) return;
    const index = request.deleteTableColumn.tableCellLocation.tableStartLocation.index;
    const table = this.content.find((e) => e.table && e.startIndex === index).table;
    for (const row of table.tableRows) {
      if ((row.tableCells[0].tableCellStyle?.columnSpan ?? 1) < 2) continue;
      for (const p of row.tableCells[0].content)
        for (const run of p.paragraph.elements) {
          if (!run.textRun) continue;
          const { bold, italic, ...kept } = run.textRun.textStyle ?? {};
          run.textRun.textStyle = kept;
        }
    }
  }
}

/** The bold and italic of the prompt's middle run in a document as served. */
function promptStyle(json, text) {
  const runs = json.tabs[0].documentTab.body.content
    .flatMap((e) => e.table?.tableRows ?? [])
    .flatMap((r) => r.tableCells[0].content)
    .flatMap((p) => p.paragraph?.elements ?? []);
  const { bold, italic } = runs.find((r) => r.textRun?.content === text).textRun.textStyle;
  return { bold, italic };
}

/**
 * The old form with an image in the merged `after` row of the first question form (as watering_dark has an
 * explanation picture in a question); returns the document and that table.
 */
function withImageInForm() {
  const document = oldForm();
  const tab = document.tabs[0].documentTab;
  const isForm = (e) => e.table?.tableRows.some((r) => !r.tableCells[0].tableCellStyle?.columnSpan);
  const table = tab.body.content.find(isForm);
  const id = 'kix.formpicture';
  tab.inlineObjects = {
    ...tab.inlineObjects,
    [id]: {
      objectId: id,
      inlineObjectProperties: {
        embeddedObject: {
          size: { width: { magnitude: 480, unit: 'PT' }, height: { magnitude: 270, unit: 'PT' } },
          imageProperties: { contentUri: 'https://lh7-rt.googleusercontent.com/docsz/secret-token?key=abc' },
        },
      },
    },
  };
  const elements = [{ inlineObjectElement: { inlineObjectId: id } }, { textRun: { content: '\n' } }];
  const picture = { paragraph: { elements } };
  const cells = [
    { content: [paragraph([textRun('after')]), picture], tableCellStyle: { columnSpan: 3 } },
    { content: [paragraph([])], tableCellStyle: {} },
    { content: [paragraph([])], tableCellStyle: {} },
  ];
  table.table.tableRows.push({ tableCells: cells });
  table.table.rows = table.table.tableRows.length;
  return { document, table };
}

/**
 * Google as seen on a Drive check copy (2026-11-21, watering_dark): deleting a column re-creates the content of
 * the merged cells it moves, an inline image as a new inline object (new ID).
 */
class ReobjectingDoc extends FakeDoc {
  apply(request) {
    super.apply(request);
    if (!('deleteTableColumn' in request)) return;
    const index = request.deleteTableColumn.tableCellLocation.tableStartLocation.index;
    const tab = this.document.tabs[0].documentTab;
    const table = this.content.find((e) => e.table && e.startIndex === index).table;
    for (const row of table.tableRows) {
      if ((row.tableCells[0].tableCellStyle?.columnSpan ?? 1) < 2) continue;
      for (const p of row.tableCells[0].content)
        for (const e of p.paragraph.elements) {
          if (!e.inlineObjectElement) continue;
          const fresh = `${e.inlineObjectElement.inlineObjectId}.moved`;
          tab.inlineObjects[fresh] = { ...tab.inlineObjects[e.inlineObjectElement.inlineObjectId], objectId: fresh };
          e.inlineObjectElement = { inlineObjectId: fresh };
        }
    }
  }
}

let ledgers = 0;
const runStrip = (google, extra = {}) =>
  stripIds({
    targets: async () => [...google.docs.keys()].map((id) => ({ id, label: `Georgia/${id}/lesson/ru` })),
    codeRoot,
    apply: false,
    ledger: path.join(root, `ledger-${(ledgers += 1)}.json`),
    client: { clientId: 'client', clientSecret: null },
    log: () => {},
    fetchImpl: google.fetchImpl,
    authorizeImpl: async () => 'ya29.fake-owner-token',
    ...extra,
  });

const visibleIds = (json) => JSON.stringify(json.tabs[0].documentTab.body).match(/\{#[^}]*\}/g) ?? [];
const answerTables = (json) =>
  json.tabs[0].documentTab.body.content.filter((e) =>
    e.table?.tableRows.some((r) => !r.tableCells[0].tableCellStyle?.columnSpan),
  );

describe('foliwake drive strip-ids (slide IDs are slugs, no named ranges)', () => {
  test('a dry run lists the slide IDs that become slugs, keeps meaningful answer IDs, writes nothing', async () => {
    const google = fakeDocs({ docOld1: oldForm() });
    const report = await runStrip(google);
    const [result] = report.results;
    assert.equal(result.status, 'would-strip', result.detail);
    assert.ok(result.columns > 0);
    assert.deepEqual(result.renamed.slice(0, 2), [
      { from: 'intro', to: 'kak-ponyat-sadovyy-ukazatel' },
      { from: 'T1-up', to: 'planka-podnyata-podozhdite' },
    ]);
    assert.ok(result.kept > 0, 'left, straight, … are not their place: kept typed');
    assert.equal(google.writes(), 0);
    const summary = stripSummaryLines(report).join('\n');
    assert.match(summary, /Dry run: nothing was written/);
    assert.match(summary, /Slide IDs that become slugs/);
  });

  test('--apply: one batchUpdate; no visible slide ID, no ID column, no named range; answers keep their IDs', async () => {
    const google = fakeDocs({ docOld1: oldForm() });
    const ledger = path.join(root, 'apply-ledger.json');
    const [result] = (await runStrip(google, { apply: true, ledger })).results;
    assert.equal(result.status, 'stripped', result.detail);
    assert.equal(google.writes(), 1);
    assert.equal(google.copyWrites(), 1, 'the same requests ran on a Drive copy first');
    assert.deepEqual([google.deleted, google.copies.size], [['copy1'], 0], 'the copy is deleted');
    const json = google.docs.get('docOld1').json();
    const shown = visibleIds(json);
    assert.ok(shown.length > 0 && shown.every((id) => /^\{#(left|straight|right|uturn|none)\}$/.test(id)), shown.join(' '));
    assert.deepEqual(json.tabs[0].documentTab.namedRanges, {});
    const tables = answerTables(json);
    assert.ok(tables.length > 0);
    assert.ok(tables.every((t) => t.table.columns === 2 && t.table.tableRows.every((r) => r.tableCells.length === 2)));
    const recorded = JSON.parse(await readFile(ledger, 'utf8'));
    assert.deepEqual(recorded.documents.docOld1.renamed, result.renamed);
    const [again] = (await runStrip(google, { apply: true, ledger })).results;
    assert.equal(again.status, 'done-before', 'a rerun skips it: an {#id} typed later stays');
    assert.equal(google.writes(), 1);
    const fresh = (await runStrip(google)).results[0];
    assert.equal(fresh.status, 'nothing-to-do', 'only the kept answer IDs are visible, and they stay');
  });

  test('requests run from the end backwards: column deletions after the edits inside their table', async () => {
    const google = fakeDocs({ docOld1: oldForm() });
    await runStrip(google, { apply: true });
    const requests = google.docs.get('docOld1').requests;
    const at = (r) =>
      r.deleteContentRange?.range.startIndex ??
      r.insertText?.location.index ??
      r.deleteTableColumn?.tableCellLocation.tableStartLocation.index ??
      null;
    const indexes = requests.map(at).filter((i) => i !== null);
    assert.deepEqual(indexes, [...indexes].sort((a, b) => b - a));
    assert.ok(requests.every((r) => !('createNamedRange' in r)));
  });

  test('the page read back differs after --apply: reported, and the run stops before the next document', async () => {
    const google = fakeDocs({ docA: oldForm(), docB: oldForm() });
    const fake = google.docs.get('docA');
    const json = fake.json.bind(fake);
    fake.json = () => {
      const answer = json();
      if (fake.revision > 1) answer.tabs[0].documentTab.body.content.push(paragraph([textRun('Edited meanwhile\n')]));
      return answer;
    };
    const report = await runStrip(google, { apply: true });
    assert.deepEqual(
      report.results.map((r) => r.status),
      ['differs'],
    );
    assert.match(report.stopped, /docA.*the page changed \(its body.*version history/);
    assert.equal(google.writes(), 1);
  });

  test('Google applies a request otherwise than the local check: the copy shows it, the document is not written', async () => {
    // 2026-11-21, watering_special: the dry run passed, the real batchUpdate changed the page (body line 42, the
    // question prompt: a Heading 3 with a bold run in a merged cell of a form whose ID column goes). Here a fake
    // Google that turns the merged cells' runs bold when it deletes a column stands for such a difference.
    class BoldingDoc extends FakeDoc {
      apply(request) {
        super.apply(request);
        if (!('deleteTableColumn' in request)) return;
        const index = request.deleteTableColumn.tableCellLocation.tableStartLocation.index;
        const table = this.content.find((e) => e.table && e.startIndex === index).table;
        for (const row of table.tableRows) {
          if ((row.tableCells[0].tableCellStyle?.columnSpan ?? 1) < 2) continue;
          for (const p of row.tableCells[0].content)
            for (const run of p.paragraph.elements) if (run.textRun) run.textRun.textStyle = { ...run.textRun.textStyle, bold: true };
        }
      }
    }
    const { document, prompt } = withBoldPrompt();
    const google = fakeDocs({ docA: document, docB: oldForm() }, BoldingDoc);
    const dry = await runStrip(google);
    assert.equal(dry.results[0].status, 'would-strip', 'the local check cannot see what Google does');
    const report = await runStrip(google, { apply: true });
    assert.deepEqual(
      report.results.map((r) => r.status),
      ['differs'],
    );
    assert.match(report.stopped, /docA\/lesson\/ru: nothing written: on a Drive copy Google changed the page \(its body, from line \d+: ".*" became ".*<strong>/);
    assert.equal(google.writes(), 0, 'the document itself is untouched');
    assert.equal(google.copyWrites(), 1);
    assert.deepEqual(google.deleted, ['copy1']);
    await checkDiagnostic(report.stopped, prompt);
  });

  test('Google drops inline styles of moved merged cells: the batch puts them back after the column', async () => {
    const { document, prompt } = withBoldPrompt();
    const middle = prompt.paragraph.elements[1].textRun.content;
    const google = fakeDocs({ docA: document }, DroppingDoc);
    const [result] = (await runStrip(google, { apply: true })).results;
    assert.equal(result.status, 'stripped', result.detail);
    const sent = google.docs.get('docA').requests;
    const kinds = sent.map((r) => Object.keys(r)[0]);
    const restore = kinds.indexOf('updateTextStyle');
    const lastColumnRequest = kinds.slice(0, restore).lastIndexOf('updateTableCellStyle');
    assert.ok(restore > lastColumnRequest && kinds.slice(lastColumnRequest + 1, restore).length === 0, kinds.join(' '));
    const column = kinds.slice(0, restore).lastIndexOf('deleteTableColumn');
    assert.ok(kinds.slice(column, restore).every((k) => /Table/.test(k)), 'right after that table\'s column requests');
    const startOf = (r) => JSON.stringify(r).match(/"tableStartLocation":\{"index":(\d+)/)?.[1];
    assert.ok(sent.slice(column, restore).every((r) => startOf(r) === startOf(sent[column])), 'one table');
    const { updateTextStyle } = sent[restore];
    const { textStyle, fields } = updateTextStyle;
    assert.deepEqual([textStyle, fields], [{ bold: true, italic: true }, 'bold,italic']);
    assert.equal(updateTextStyle.range.endIndex - updateTextStyle.range.startIndex, middle.length);
    assert.equal(sent.filter((r) => 'updateTextStyle' in r).length, 1, 'only runs with a style that is on');
    assert.deepEqual(promptStyle(google.docs.get('docA').json(), middle), { bold: true, italic: true });
  });

  test('without the style requests the Drive copy check stops the run (what happened on 2026-11-21)', async () => {
    const { document, prompt } = withBoldPrompt();
    const google = fakeDocs({ docA: document }, DroppingDoc);
    const fetchImpl = (url, init = {}) => {
      if (!url.endsWith(':batchUpdate')) return google.fetchImpl(url, init);
      const body = JSON.parse(init.body);
      body.requests = body.requests.filter((r) => !('updateTextStyle' in r));
      return google.fetchImpl(url, { ...init, body: JSON.stringify(body) });
    };
    const [result] = (await runStrip({ ...google, fetchImpl }, { apply: true })).results;
    assert.equal(result.status, 'differs');
    assert.match(result.detail, /on a Drive copy Google changed the page.*<strong>/);
    assert.equal(google.writes(), 0);
    assert.equal(prompt.paragraph.elements[1].textRun.textStyle.bold, true, 'the fixture itself is untouched');
  });

  test('a form holding an image keeps its ID column, emptied and narrowed; the image stays', async () => {
    const { document } = withImageInForm();
    const google = fakeDocs({ docI: document }, ReobjectingDoc);
    const [result] = (await runStrip(google, { apply: true })).results;
    assert.equal(result.status, 'stripped', result.detail);
    assert.equal(result.emptied, 1);
    const content = google.docs.get('docI').json().tabs[0].documentTab.body.content;
    const forms = content.filter((e) => e.table?.tableRows.some((r) => !r.tableCells[0].tableCellStyle?.columnSpan));
    const [kept, ...others] = forms;
    assert.equal(kept.table.columns, 3, 'the form with the image keeps its ID column');
    assert.ok(others.length > 0 && others.every((t) => t.table.columns === 2), 'the others lose it');
    const answerRows = kept.table.tableRows.filter((r) => !r.tableCells[0].tableCellStyle?.columnSpan);
    const textsOf = (cell) => cell.content.map((p) => p.paragraph.elements.map((e) => e.textRun?.content));
    const idTexts = answerRows.map((r) => textsOf(r.tableCells[0]));
    assert.ok(idTexts.every((cell) => JSON.stringify(cell) === '[["\\n"]]'), JSON.stringify(idTexts));
    const widths = kept.table.tableStyle.tableColumnProperties.map((c) => c.width?.magnitude);
    assert.deepEqual(widths.slice(0, 2), [6, 44 + 411 - 6], 'the table keeps its width');
    assert.ok(JSON.stringify(kept).includes('"inlineObjectId":"kix.formpicture"'), 'no new inline object');
  });

  test('deleting the column of a form with an image: the copy check stops (2026-11-21, watering_dark)', async () => {
    const { document, table } = withImageInForm();
    const google = fakeDocs({ docI: document }, ReobjectingDoc);
    const start = google.docs.get('docI').json().tabs[0].documentTab.body.content.find((e) =>
      JSON.stringify(e).includes('kix.formpicture'),
    ).startIndex;
    const answerRow = table.table.tableRows.findIndex((r) => !r.tableCells[0].tableCellStyle?.columnSpan);
    const tableCellLocation = { tableStartLocation: { index: start }, rowIndex: answerRow, columnIndex: 0 };
    const deleteColumn = { deleteTableColumn: { tableCellLocation } };
    const fetchImpl = (url, init = {}) => {
      if (!url.endsWith(':batchUpdate')) return google.fetchImpl(url, init);
      const body = JSON.parse(init.body);
      const indexOf = (r) => Number(JSON.stringify(r).match(/"(?:startIndex|index)":(\d+)/)?.[1] ?? 0);
      const at = body.requests.findIndex((r) => indexOf(r) < start);
      body.requests.splice(at < 0 ? body.requests.length : at, 0, deleteColumn);
      body.requests = body.requests.filter((r) => !(r.updateTableColumnProperties?.tableStartLocation.index === start));
      return google.fetchImpl(url, { ...init, body: JSON.stringify(body) });
    };
    const [result] = (await runStrip({ ...google, fetchImpl }, { apply: true })).results;
    assert.equal(result.status, 'differs');
    assert.match(result.detail, /on a Drive copy Google changed the page \(its body, from line \d+: "<figure><img/);
    assert.equal(google.writes(), 0);
    const file = /\(details: (.+\.json)\)$/.exec(result.detail)[1];
    const diagnostic = JSON.parse(await readFile(file, 'utf8'));
    const after = JSON.stringify(diagnostic.element.after);
    assert.ok(after.includes('kix.formpicture.moved'), 'the element holding the image');
    const [before] = diagnostic.images.before.filter((i) => i.objectId === 'kix.formpicture');
    assert.deepEqual([before.contentUriHost, before.size.width.magnitude], ['lh7-rt.googleusercontent.com', 480]);
    assert.match(before.at, /^body\.content\[\d+\]\.table\.tableRows\[\d+\]\.tableCells\[0\]\.content\[1\]/);
    assert.ok(diagnostic.images.after.some((i) => i.objectId === 'kix.formpicture.moved'));
    assert.doesNotMatch(JSON.stringify(diagnostic), /secret-token|key=abc/, 'no contentUri with its token');
  });

  test('a documents.get answer with a leading and a middle section break: dry run and --apply work', async () => {
    // A real run once failed with "Cannot read properties of undefined (reading 'tableRows')" on a real document.
    const document = oldForm();
    const content = document.tabs[0].documentTab.body.content;
    const firstTable = content.findIndex((e) => e.table);
    content.splice(firstTable + 1, 0, { sectionBreak: { sectionStyle: { sectionType: 'NEXT_PAGE' } } });
    content.unshift({ sectionBreak: { sectionStyle: { sectionType: 'CONTINUOUS' } } });
    const google = fakeDocs({ docS: document });
    const served = google.docs.get('docS').json().tabs[0].documentTab.body.content;
    assert.deepEqual([served[0].startIndex, served[0].endIndex, served[1].startIndex], [undefined, 1, 1]);
    const [dry] = (await runStrip(google)).results;
    assert.equal(dry.status, 'would-strip', dry.detail);
    const [applied] = (await runStrip(google, { apply: true })).results;
    assert.equal(applied.status, 'stripped', applied.detail);
    assert.deepEqual([google.copyWrites(), google.writes()], [1, 1]);
  });

  test('a link of the page to a slide ID that changes is a difference (links from other pages are not seen)', () => {
    const body = '<p><a href="#intro">back</a></p>';
    assert.match(brokenLink({ body }, [{ from: 'intro', to: 'vstuplenie' }]), /a link to #intro, whose slide ID/);
    assert.equal(brokenLink({ body }, [{ from: 'T1-up', to: 'planka' }]), null);
  });

  test('old slide IDs are put back by position, only on slide heading lines', () => {
    const markdown = '# T {#a}\n\n## Один {#odin}\n\ntext {#odin}\n\n## Два {#keep}\n\n## Три {#tri}\n';
    assert.equal(
      slideIdsReplaced(markdown, ['odin', 'keep', 'tri'], ['x1', 'keep', 'x3']),
      '# T {#a}\n\n## Один {#x1}\n\ntext {#odin}\n\n## Два {#keep}\n\n## Три {#x3}\n',
    );
  });
});
