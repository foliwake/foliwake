// `foliwake drive to-docs --doc <ID> --replace-content` (src/sources/docs-migration/replace-content.ts): a real
// lesson (garden_tools/ru) edited in Markdown is written into the existing document it came from, against
// a fake Google: the document's page is compared with the Markdown's first (the edit is the one difference), the
// Word file goes to Drive files.update of the same file ID, and the document read back is checked again. Refused,
// with nothing written: a document with suggestions, one not at --if-revision, one edited between the check and
// the write. A document already at the Markdown's page is not written.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

import { parsePack } from '../../dist/content/pack.js';
import { lessonDocument } from '../../dist/sources/docs-migration/lesson-model.js';
import { suggestionIds } from '../../dist/sources/docs-migration/replace-content.js';
import { reportLines } from '../../dist/sources/docs-migration/report.js';
import { toDocs } from '../../dist/sources/docs-migration/to-docs.js';
import { typedDocument } from '../../dist/sources/docs-migration/versions.js';
import { FakeDoc } from './docs-fake-api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packFile = path.join(here, '..', 'plugins', 'google-docs', 'fixtures', 'lesson-blocks.json');
const packText = await readFile(packFile, 'utf8');
const { pack } = parsePack(packText);
const lessonText = await readFile(path.join(here, 'fixtures', 'docs-lessons', 'garden_tools.ru.md'), 'utf8');
const SENTENCE = 'Планка вверх устремлена — все стоят у колодца.';
const EDITED = lessonText.replace(SENTENCE, 'Планка вверх устремлена — все стоят у колодца и ждут.');
const DOC_ID = 'docExisting000001';
const DOC_URL = `https://docs.googleapis.com/v1/documents/${DOC_ID}`;
const UPDATE_URL = `https://www.googleapis.com/upload/drive/v3/files/${DOC_ID}`;
const CLIENT = { clientId: 'client', clientSecret: null };

let root;
let codeRoot;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-to-docs-in-place-'));
  codeRoot = path.join(root, 'code');
  for (const [name, definition] of Object.entries(JSON.parse(packText).blocks)) {
    await mkdir(path.join(codeRoot, 'components', name), { recursive: true });
    await writeFile(path.join(codeRoot, 'components', name, `${name}.json`), JSON.stringify(definition));
  }
  await writeFile(path.join(codeRoot, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
});
after(() => rm(root, { recursive: true, force: true }));

/** The lesson as Drive for desktop shows it, with one distinct PNG per picture; returns lesson/ru.md. */
async function lessonFolder(name, text) {
  const folder = path.join(root, name);
  await mkdir(path.join(folder, 'lesson'), { recursive: true });
  await mkdir(path.join(folder, 'images'), { recursive: true });
  const names = [...new Set([...text.matchAll(/\.\.\/images\/([^)"\s]+)/g)].map((m) => m[1]))];
  for (const [i, image] of names.entries()) {
    const background = { r: (37 * i) % 256, g: 120, b: (61 * i) % 256 };
    const png = await sharp({ create: { width: 4 + i, height: 3, channels: 3, background } }).png().toBuffer();
    await writeFile(path.join(folder, 'images', image), png);
  }
  const file = path.join(folder, 'lesson', 'ru.md');
  await writeFile(file, text);
  return file;
}

/** The document `drive to-docs` writes for `text` (answer IDs typed where needed). */
async function writtenForm(file, text) {
  const model = lessonDocument(text, pack, 'ru');
  const images = new Map();
  for (const image of model.images) {
    images.set(image.objectId, new Uint8Array(await readFile(path.resolve(path.dirname(file), image.url))));
  }
  const site = { pack, authoringDefault: 'blocks-v3', title: 'ru' };
  const typed = await typedDocument(model.document, model.ids, images, site);
  return { document: typed.document, images: model.images };
}

/**
 * A fake Google holding one existing document, the form of `currentText`: documents.get answers it (with
 * `suggestions` marks when read inline), files.update replaces it with the form of `writtenText` (Google's import
 * of the Word file the tool sends, `edit` may change it) at the next revision. `between` runs after each read.
 */
async function fakeGoogle(file, currentText, options = {}) {
  const { writtenText = EDITED, suggestions = null, edit = (doc) => doc, between = () => {} } = options;
  const current = await writtenForm(file, currentText);
  const written = await writtenForm(file, writtenText);
  const state = { doc: new FakeDoc(current.document), updates: [], reads: 0 };
  const fetchImpl = async (url, init = {}) => {
    if (url.startsWith(UPDATE_URL)) return update(state, written, url, init);
    if (url.startsWith(DOC_URL)) return read(state, url, { suggestions, edit, between });
    const image = [...current.images, ...written.images].find((i) => url.endsWith(i.objectId));
    if (image) return new Response(await readFile(path.resolve(path.dirname(file), image.url)));
    return new Response('not found', { status: 404 });
  };
  return { state, fetchImpl, authorizeImpl: async () => 'ya29.fake-owner-token' };
}

function update(state, written, url, init) {
  state.updates.push({ url, method: init.method, type: init.headers['content-type'], bytes: init.body.length });
  const revision = state.doc.revision + 1;
  state.doc = new FakeDoc(written.document);
  state.doc.revision = revision;
  return Response.json({ id: DOC_ID, mimeType: 'application/vnd.google-apps.document' });
}

function read(state, url, { suggestions, edit, between }) {
  const inline = url.includes('suggestionsViewMode=SUGGESTIONS_INLINE');
  const json = edit(state.doc.json());
  if (inline && suggestions) firstRun(json).suggestedInsertionIds = suggestions;
  state.reads += 1;
  between(state);
  return Response.json(json);
}

/** The first text run of the document's first paragraph (where a fake suggestion is marked). */
const firstRun = (json) => json.tabs[0].documentTab.body.content[1].paragraph.elements[0];

const replace = (file, google, extra = {}) =>
  toDocs({
    file,
    codeRoot,
    out: path.join(root, 'out', `${path.basename(path.dirname(path.dirname(file)))}.docx`),
    upload: { folderId: '', client: CLIENT },
    documentId: DOC_ID,
    replaceContent: true,
    acceptDiff: false,
    archive: null,
    log: () => {},
    fetchImpl: google.fetchImpl,
    authorizeImpl: google.authorizeImpl,
    ...extra,
  });

describe('foliwake drive to-docs --replace-content', () => {
  test('the edit is printed first, written into the same file ID; read back, the same page', async () => {
    const file = await lessonFolder('write_case', EDITED);
    const google = await fakeGoogle(file, lessonText);
    const logged = [];
    const saved = path.join(root, 'saved-images');
    const report = await replace(file, google, { log: (line) => logged.push(line), saveImages: saved });
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.local, []);
    assert.equal(report.inPlace.before.differences.length, 1);
    assert.match(report.inPlace.before.differences[0].markdown, /у колодца и ждут/);
    assert.match(logged.join('\n'), /what the write changes: the pages differ in 1 place\.[\s\S]*и ждут/);
    assert.equal(google.state.updates.length, 1);
    const [sent] = google.state.updates;
    assert.equal(sent.method, 'PATCH');
    assert.match(sent.url, /uploadType=multipart/);
    assert.match(sent.type, /^multipart\/related; boundary=/);
    assert.deepEqual(report.remote, []);
    assert.equal(report.documentId, DOC_ID);
    const { written, revisionBefore, revisionAfter } = report.inPlace;
    assert.deepEqual([written, revisionBefore, revisionAfter], [true, 'rev1', 'rev2']);
    assert.match(reportLines(report).join('\n'), /written in place \(the same file ID; revision rev1 → rev2/);
    assert.match(reportLines(report).join('\n'), /Document docExisting000001 as written: the same page\./);
    assert.ok((await readdir(saved)).length > 0, '--save-images keeps the written document\'s pictures');
  });

  test('a document already at the Markdown\'s page is not written', async () => {
    const file = await lessonFolder('same_case', lessonText);
    const google = await fakeGoogle(file, lessonText);
    const report = await replace(file, google);
    assert.deepEqual([report.problems, report.remote, report.inPlace.written], [[], [], false]);
    assert.equal(google.state.updates.length, 0);
  });

  test('a document with open suggestions is refused, nothing written', async () => {
    const file = await lessonFolder('suggestions_case', EDITED);
    const google = await fakeGoogle(file, lessonText, { suggestions: ['suggest.abc', 'suggest.def'] });
    const report = await replace(file, google);
    assert.match(report.problems.join('\n'), /has 2 open suggestions: accept or reject them first/);
    assert.equal(google.state.updates.length, 0);
    assert.equal(report.remote, null);
  });

  test('a suggestion marked by one ID (suggestedInsertionId of a picture) is refused, nothing written', async () => {
    const file = await lessonFolder('single_suggestion_case', EDITED);
    const google = await fakeGoogle(file, lessonText);
    const plain = google.fetchImpl;
    google.fetchImpl = async (url, init) => {
      const response = await plain(url, init);
      if (!url.includes('suggestionsViewMode=SUGGESTIONS_INLINE')) return response;
      const json = await response.json();
      json.tabs[0].documentTab.positionedObjects = { 'kix.p1': { suggestedInsertionId: 'suggest.one' } };
      return Response.json(json);
    };
    const report = await replace(file, google);
    assert.match(report.problems.join('\n'), /has 1 open suggestion: accept or reject them first/);
    assert.equal(google.state.updates.length, 0);
  });

  test('--if-revision: a document at another revision is refused, nothing written', async () => {
    const file = await lessonFolder('if_revision_case', EDITED);
    const google = await fakeGoogle(file, lessonText);
    const report = await replace(file, google, { ifRevision: 'rev0' });
    assert.match(report.problems.join('\n'), /is at revision rev1, not rev0 \(--if-revision\)/);
    assert.equal(google.state.updates.length, 0);
  });

  test('a document edited between the check and the write is refused, nothing written', async () => {
    const file = await lessonFolder('race_case', EDITED);
    const between = (state) => {
      if (state.reads === 2) state.doc.revision += 1;
    };
    const google = await fakeGoogle(file, lessonText, { between });
    const report = await replace(file, google);
    const changed = /changed since it was checked \(revision rev1 → rev2\): nothing written/;
    assert.match(report.problems.join('\n'), changed);
    assert.equal(google.state.updates.length, 0);
  });

  test('a document edited while it is read is refused, nothing written', async () => {
    const file = await lessonFolder('read_race_case', EDITED);
    const between = (state) => {
      if (state.reads === 1) state.doc.revision += 1;
    };
    const google = await fakeGoogle(file, lessonText, { between });
    const report = await replace(file, google);
    assert.match(report.problems.join('\n'), /changed while it was read \(revision rev1 → rev2\): nothing written/);
    assert.equal(google.state.updates.length, 0);
  });

  test('a document at the Markdown\'s page but edited since it was checked: refused, not the same', async () => {
    const file = await lessonFolder('same_race_case', lessonText);
    const between = (state) => {
      if (state.reads === 2) state.doc.revision += 1;
    };
    const google = await fakeGoogle(file, lessonText, { between });
    const report = await replace(file, google);
    assert.match(report.problems.join('\n'), /changed since it was checked \(revision rev1 → rev2\)/);
    assert.equal(report.remote, null);
    assert.equal(google.state.updates.length, 0);
  });

  test('a written document that compiles otherwise: every difference is listed', async () => {
    const file = await lessonFolder('lost_case', EDITED);
    const edit = (doc) => {
      const text = JSON.stringify(doc).replace('и ждут', 'и ждут!');
      return JSON.parse(text);
    };
    const google = await fakeGoogle(file, lessonText, { writtenText: EDITED });
    const plain = google.fetchImpl;
    google.fetchImpl = async (url, init) => {
      const response = await plain(url, init);
      if (!url.startsWith(DOC_URL) || google.state.updates.length === 0) return response;
      return Response.json(edit(await response.json()));
    };
    const report = await replace(file, google);
    assert.equal(google.state.updates.length, 1);
    assert.equal(report.remote.length, 1);
    assert.match(report.remote[0].document, /и ждут!/);
    assert.match(reportLines(report).join('\n'), /as written: the pages differ in 1 place/);
  });

  for (const [shape, addTab] of Object.entries({
    'a second tab': (json) => json.tabs.push({ tabProperties: { tabId: 't.1' }, documentTab: {} }),
    'a nested tab': (json) => (json.tabs[0].childTabs = [{ tabProperties: { tabId: 't.0.1' }, documentTab: {} }]),
  })) {
    test(`a document with ${shape} is refused (the write would replace every tab), nothing written`, async () => {
      const file = await lessonFolder(`tabs_case_${shape.replace(/ /g, '_')}`, EDITED);
      const google = await fakeGoogle(file, lessonText, { edit: (json) => (addTab(json), json) });
      const report = await replace(file, google);
      assert.match(report.problems.join('\n'), /has 2 tabs: only the first is checked, the write replaces them all/);
      assert.equal(google.state.updates.length, 0);
    });
  }

  test('a document whose page cannot be compiled is refused: what the write changes is not known', async () => {
    const file = await lessonFolder('broken_case', EDITED);
    const breakCaption = (json) => {
      const caption = JSON.stringify(json).replace(/"Вопрос \(/, '"Нет такого блока (');
      return JSON.parse(caption);
    };
    const google = await fakeGoogle(file, lessonText, { edit: breakCaption });
    const report = await replace(file, google);
    const unknown = /cannot be compared with the Markdown .*: what the write changes is not known/;
    assert.match(report.problems.join('\n'), unknown);
    assert.equal(google.state.updates.length, 0);
  });

  test('a written document that cannot be read back: reported as written, not verified', async () => {
    const file = await lessonFolder('unread_case', EDITED);
    const google = await fakeGoogle(file, lessonText);
    const plain = google.fetchImpl;
    google.fetchImpl = async (url, init) => {
      const lost = url.startsWith(DOC_URL) && google.state.updates.length > 0;
      return lost ? new Response('unavailable', { status: 503 }) : plain(url, init);
    };
    const report = await replace(file, google);
    assert.equal(google.state.updates.length, 1);
    assert.equal(report.inPlace.written, true);
    const unverified = /was written, but not read back \(.*HTTP 503.*\): check it with drive check/;
    assert.match(report.problems.join('\n'), unverified);
    const lines = reportLines(report).join('\n');
    assert.match(lines, /written in place \(the same file ID; revision rev1 → not read back;/);
    assert.doesNotMatch(lines, /is at revision rev1/, 'the revision before is not the document\'s any more');
  });

  test('a write whose answer is lost: reported as not known, never as written', async () => {
    const file = await lessonFolder('lost_answer_case', EDITED);
    const google = await fakeGoogle(file, lessonText);
    const plain = google.fetchImpl;
    google.fetchImpl = async (url, init) => {
      if (!url.startsWith(UPDATE_URL)) return plain(url, init);
      await plain(url, init);
      throw new TypeError('fetch failed');
    };
    const report = await replace(file, google);
    assert.equal(report.inPlace.written, false);
    assert.doesNotMatch(reportLines(report).join('\n'), /written in place|is at revision rev1/);
    const unknown = /fetch failed; whether document docExisting000001 was written is not known/;
    assert.match(report.problems.join('\n'), unknown);
  });

  test('suggestion marks are found as one ID, as lists of IDs and as maps keyed by them', () => {
    const document = {
      body: [{ suggestedInsertionIds: ['a'] }, { style: { suggestedTextStyleChanges: { b: {}, a: {} } } }],
      plain: { suggestedDeletionIds: [] },
    };
    assert.deepEqual([...suggestionIds(document)].sort(), ['a', 'b']);
    const single = { lists: { l1: { suggestedInsertionId: 'c' } }, objects: { o1: { suggestedDeletionIds: ['d'] } } };
    assert.deepEqual([...suggestionIds(single)].sort(), ['c', 'd']);
    assert.equal(suggestionIds({ tabs: [{ body: { content: [] } }] }).size, 0);
  });
});
