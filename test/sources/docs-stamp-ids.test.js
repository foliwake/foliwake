// `drive stamp-ids` (authors never see or type {#…}) on documents uploaded before: a real
// lesson (garden_tools/ru) in the old form (`{#id}` ending slide headings, answer rows `ID | answer | mark`)
// against a fake Docs API (docs-fake-api.js): a dry run writes nothing; --apply stamps every ID as a named range,
// deletes the visible ones and the ID column, and the page stays the same; a rerun has nothing to do; a change that
// would alter a page stops the run.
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
import { stampIds } from '../../dist/sources/docs-migration/stamp-ids.js';
import { stampSummaryLines } from '../../dist/sources/docs-migration/stamp-report.js';
import { folderTargets, manifestTargets } from '../../dist/sources/docs-migration/stamp-targets.js';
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
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-stamp-ids-test-'));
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

/** A fake Docs API holding documents by ID. */
function fakeDocs(documents) {
  const docs = new Map(Object.entries(documents).map(([id, d]) => [id, new FakeDoc(d)]));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET' });
    const match = /^https:\/\/docs\.googleapis\.com\/v1\/documents\/([^?:]+)(:batchUpdate)?/.exec(url);
    const doc = match && docs.get(decodeURIComponent(match[1]));
    if (!doc) return new Response('not found', { status: 404 });
    return match[2] ? doc.batchUpdate(JSON.parse(init.body)) : Response.json(doc.json());
  };
  return { docs, calls, fetchImpl, writes: () => calls.filter((c) => c.url.endsWith(':batchUpdate')).length };
}

const runStamp = (google, extra = {}) =>
  stampIds({
    targets: async () => [...google.docs.keys()].map((id) => ({ id, label: `Georgia/${id}/lesson/ru` })),
    codeRoot,
    apply: false,
    keepIdColumn: false,
    client: { clientId: 'client', clientSecret: null },
    log: () => {},
    fetchImpl: google.fetchImpl,
    authorizeImpl: async () => 'ya29.fake-owner-token',
    ...extra,
  });

describe('foliwake drive stamp-ids', () => {
  const visibleIds = (json) => JSON.stringify(json.tabs[0].documentTab.body).match(/\{#[^}]*\}/g) ?? [];

  test('a dry run counts what it would change and writes nothing', async () => {
    const google = fakeDocs({ docOld1: oldForm() });
    const report = await runStamp(google);
    const [result] = report.results;
    assert.equal(result.status, 'would-stamp', result.detail);
    const model = lessonDocument(lessonText, pack, 'ru');
    assert.equal(result.ranges, model.ids.filter((w) => w.id !== null).length);
    assert.ok(result.columns > 0);
    assert.equal(google.writes(), 0);
    assert.match(stampSummaryLines(report).join('\n'), /Dry run: nothing was written/);
  });

  test('--apply: every ID becomes a named range, the visible ones and the ID column go, the page stays; a rerun does nothing', async () => {
    const google = fakeDocs({ docOld1: oldForm() });
    const [result] = (await runStamp(google, { apply: true })).results;
    assert.equal(result.status, 'stamped', result.detail);
    const json = google.docs.get('docOld1').json();
    assert.deepEqual(visibleIds(json), []);
    const names = Object.keys(json.tabs[0].documentTab.namedRanges);
    assert.ok(
      ['fw1:slide:intro', 'fw1:slide:T1-up', 'fw1:opt:straight', 'fw1:opt:a2'].every((n) => names.includes(n)),
      names.join(' '),
    );
    const withAnswers = json.tabs[0].documentTab.body.content.filter((e) =>
      e.table?.tableRows.some((r) => !r.tableCells[0].tableCellStyle?.columnSpan),
    );
    assert.ok(withAnswers.length > 0);
    assert.ok(
      withAnswers.every((t) => t.table.columns === 2 && t.table.tableRows.every((r) => r.tableCells.length === 2)),
    );
    assert.deepEqual(
      withAnswers[0].table.tableStyle.tableColumnProperties.map((c) => c.width.magnitude),
      [411, 40],
    );
    assert.equal(google.writes(), 2, 'one batchUpdate for the IDs, one for the columns');
    const again = await runStamp(google, { apply: true });
    assert.equal(again.results[0].status, 'nothing-to-do');
    assert.equal(google.writes(), 2);
  });

  test('--keep-id-column: the ID cells are emptied, the column stays', async () => {
    const google = fakeDocs({ docOld1: oldForm() });
    const [result] = (await runStamp(google, { apply: true, keepIdColumn: true })).results;
    assert.equal(result.status, 'stamped', result.detail);
    const json = google.docs.get('docOld1').json();
    assert.deepEqual(visibleIds(json), []);
    assert.ok(json.tabs[0].documentTab.body.content.filter((e) => e.table).every((t) => t.table.columns === 3));
    assert.equal(google.writes(), 1);
  });

  test('Google refuses to delete a column: the IDs are invisible, the empty column stays, a rerun tries again', async () => {
    const google = fakeDocs({ docOld1: oldForm() });
    google.docs.get('docOld1').refuse = 'deleteTableColumn';
    const [result] = (await runStamp(google, { apply: true })).results;
    assert.equal(result.status, 'stamped', result.detail);
    assert.match(result.detail, /the empty ID column stays/);
    google.docs.get('docOld1').refuse = null;
    const [again] = (await runStamp(google, { apply: true })).results;
    assert.deepEqual([again.status, again.ranges, again.removed], ['stamped', 0, 0]);
    const answers = google.docs
      .get('docOld1')
      .json()
      .tabs[0].documentTab.body.content.filter((e) =>
        e.table?.tableRows.some((r) => !r.tableCells[0].tableCellStyle?.columnSpan),
      );
    assert.ok(answers.every((t) => t.table.columns === 2));
  });

  test('a change that would alter a page: nothing is written to that document and the run stops', async () => {
    const google = fakeDocs({ docA: oldForm(), docB: oldForm() });
    const fake = google.docs.get('docA');
    const heading = fake.content.find((e) => e.paragraph?.paragraphStyle.namedStyleType === 'HEADING_2');
    fake.ranges.set(heading, [['fw1:slide:aaa', 0]]);
    const report = await runStamp(google, { apply: true });
    assert.deepEqual(
      report.results.map((r) => r.status),
      ['differs'],
    );
    assert.match(report.stopped, /docA.*nothing written: the page would change \(its body/);
    assert.equal(google.writes(), 0);
  });

  test('the documents of a manifest (done ones) and of a folder tree', async () => {
    const file = path.join(root, 'manifest.json');
    const item = (status, documentId) => ({
      status,
      page: '/x',
      folderId: 'f',
      documentId,
      detail: null,
      at: '2026-11-20T00:00:00Z',
    });
    const items = {
      'b/lesson/ru.md': item('done', 'docB'),
      'a/lesson/ru.md': item('done', 'docA'),
      'c/lesson/ru.md': item('differs', 'docC'),
    };
    await writeFile(file, JSON.stringify({ version: 1, to: 'root', subfolder: 'Georgia', folders: {}, items }));
    assert.deepEqual(await manifestTargets(file), [
      { id: 'docA', label: 'a/lesson/ru.md' },
      { id: 'docB', label: 'b/lesson/ru.md' },
    ]);
    const tree = {
      root: [['f1', 'topic', 'application/vnd.google-apps.folder']],
      f1: [
        ['d1', 'ru', 'application/vnd.google-apps.document'],
        ['x', 'notes.pdf', 'application/pdf'],
      ],
    };
    const fetchImpl = async (url) => {
      const parent = /'(.*?)' in parents/.exec(new URL(url).searchParams.get('q'))[1];
      return Response.json({ files: (tree[parent] ?? []).map(([id, name, mimeType]) => ({ id, name, mimeType })) });
    };
    assert.deepEqual(await folderTargets('token', 'root', fetchImpl), [{ id: 'd1', label: 'topic/ru' }]);
  });
});
