// readItem / openMedia of google-drive-markdown (`docs: read`): ONE Google Docs document read by its file ID
// for an author's view, without a scan or a folder listing, its images deferred to openMedia. Fake Drive and
// Docs answers (docs-helpers.js); the request counts are the plugin's budget.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, describe, test } from 'node:test';

import { DocBuilder, makeDocsDrive } from './docs-helpers.js';
import {
  DOC_MIME,
  DriveTree,
  FAST_SETTLE,
  PNG,
  createPlugin,
  fakeSecretRegistry,
  makeOp,
  makeServiceAccount,
  ok,
  pluginDir,
  settingsFor,
  validators,
} from './helpers.js';

const { forgetDocFolders } = await import(`${pluginDir}/dist/lib/readers/doc-folders.js`);
const { forgetViewImages } = await import(`${pluginDir}/../google-docs/dist/view-media.js`);

const IMAGE = 'https://lh7-rt.googleusercontent.com/docsz/AD_4nXa-view-image?key=fixture-key-view';
const READ = { identity: 'file-id', docs: 'read' };

function lessonDoc(text = 'Everybody stops.', image = IMAGE) {
  const doc = new DocBuilder().title('Tools');
  doc.heading(2, 'Arm raised');
  doc.picture(image, 'An officer with a raised arm');
  doc.text(text);
  const json = doc.json();
  const object = json.tabs[0].documentTab.inlineObjects['kix.img1'].inlineObjectProperties.embeddedObject;
  object.size = { width: { magnitude: 300, unit: 'PT' }, height: { magnitude: 150, unit: 'PT' } };
  return json;
}

function tree() {
  const t = new DriveTree({ 'lesson/en.md': '---\ntitle: Tools\n---\n\n# Tools\n' });
  const id = t.add('lesson/ru', { mimeType: DOC_MIME, version: '17', doc: lessonDoc() });
  const outside = t.add('../elsewhere', { mimeType: DOC_MIME, version: '3', doc: lessonDoc() });
  t.files[outside].parents = ['someOtherFolder000000000'];
  t.images = { [IMAGE]: PNG };
  return { t, id, outside, markdown: t.idOf('lesson/en.md') };
}

async function open(t, settings = settingsFor(READ)) {
  const sa = makeServiceAccount();
  const plugin = createPlugin({ settle: FAST_SETTLE });
  const drive = makeDocsDrive(t, sa);
  const logger = { info: () => {}, warn: () => {} };
  const ctx = { sourceId: 'lessons', credentials: { serviceAccountKey: sa.json }, logger, registerSecret: fakeSecretRegistry().registerSecret };
  const session = await plugin.create(settings, ctx);
  const { op } = makeOp(drive.fetch);
  return { session, drive, op };
}

// Drive requests (the fake Drive records them) plus Docs reads (docs-helpers.js records those).
const googleCalls = (drive) => [...drive.requests.filter((r) => !r.url.startsWith('https://oauth2.')), ...drive.docReads()];
const read = async (session, op, nativeId, extra = {}) =>
  ok(validators.validateItemResult(await session.readItem({ nativeId, pageId: 'lesson-ru', ...extra }, op), { nativeId, pageId: 'lesson-ru' }), 'readItem');

describe('google-drive-markdown: readItem and openMedia (author view)', () => {
  beforeEach(() => {
    forgetDocFolders();
    forgetViewImages();
  });

  test('reads one document by its file ID: path from its parents, images deferred, no temporary URL out', async () => {
    const { t, id } = tree();
    const { session, drive, op } = await open(t);
    const page = await read(session, op, id);
    assert.equal(page.kind, 'ready');
    assert.equal(page.document, 'lesson/ru.md');
    assert.equal(page.revision, 'version:17');
    const markdown = new TextDecoder().decode(page.markdown);
    assert.match(markdown, /# Tools/);
    assert.equal(page.media.length, 1);
    assert.match(page.media[0].name, /^doc-media\/[0-9a-f]{40}\.png$/, 'an image name the content checks accept');
    assert.match(markdown, new RegExp(page.media[0].name));
    assert.deepEqual(page.mediaSizes, [{ handle: page.media[0].handle, width: 400, height: 200 }]);
    assert.doesNotMatch(JSON.stringify({ ...page, markdown }), /googleusercontent|fixture-key/);
    assert.equal(drive.requests.filter((r) => r.url.includes('googleusercontent')).length, 0, 'no image download');
    // files.get of the document, the root folder, one parent folder, documents.get, the version again.
    assert.equal(googleCalls(drive).length, 5);
  });

  test('a ready page carries the Docs revisionId of the content it converted', async () => {
    const { t, id } = tree();
    t.files[id].revisionId = 'AHj4eMQH3Fzi-read';
    const { session, op } = await open(t);
    const page = await read(session, op, id);
    assert.equal(page.viewRevision, 'docs:AHj4eMQH3Fzi-read');
    assert.equal(page.revision, 'version:17', 'revision stays the Drive version');
  });

  test('a known view revision is `unchanged` after files.get and a revisionId-only documents.get', async () => {
    const { t, id } = tree();
    const { session, drive, op } = await open(t);
    const page = await read(session, op, id);
    const before = googleCalls(drive).length;
    const fullReads = drive.docReads().length;
    const again = await read(session, op, id, { knownRevision: 'version:17', knownViewRevision: page.viewRevision });
    assert.deepEqual(again, { kind: 'unchanged', nativeId: id, revision: 'version:17' });
    assert.equal(googleCalls(drive).length - before, 2);
    assert.deepEqual(drive.docReads().at(-1).query, { fields: 'revisionId' });
    assert.equal(drive.docReads().length - fullReads, 1, 'the revision check only, no content read');
  });

  test('a moved or renamed document (a new Drive version, the same revisionId) is read again', async () => {
    const { t, id } = tree();
    const { session, op } = await open(t);
    const page = await read(session, op, id);
    t.files[id].name = 'renamed';
    t.files[id].version = '18';
    const moved = await read(session, op, id, { knownRevision: 'version:17', knownViewRevision: page.viewRevision });
    assert.equal(moved.kind, 'ready');
    assert.equal(moved.document, 'lesson/renamed.md');
    assert.equal(moved.viewRevision, page.viewRevision, 'the content is the same');
  });

  test('without a revisionId (a reader without edit access) every view is a full read, never stale', async () => {
    const { t, id } = tree();
    t.files[id].revisionId = null;
    const { session, drive, op } = await open(t);
    const page = await read(session, op, id);
    assert.equal('viewRevision' in page, false);
    const before = googleCalls(drive).length;
    const again = await read(session, op, id, { knownRevision: 'version:17', knownViewRevision: null });
    assert.equal(again.kind, 'ready');
    assert.equal(again.media[0].handle, page.media[0].handle, 'the same image keeps its address');
    // files.get, documents.get, the version again: no revision check without a known view revision.
    assert.equal(googleCalls(drive).length - before, 3);
    t.files[id].doc = lessonDoc('Everybody stops.', `${IMAGE}-replaced`);
    const replaced = await read(session, op, id, { knownRevision: 'version:17', knownViewRevision: null });
    assert.equal(replaced.revision, 'version:17', 'Drive has not moved its version');
    assert.notEqual(replaced.media[0].handle, page.media[0].handle, 'a replaced image gets a new address');
  });

  test('an edit is a new page at once, while the Drive version still lags', async () => {
    const { t, id } = tree();
    const { session, drive, op } = await open(t);
    const page = await read(session, op, id);
    t.files[id].doc = lessonDoc('Edited now');
    const before = googleCalls(drive).length;
    const edited = await read(session, op, id, { knownRevision: 'version:17', knownViewRevision: page.viewRevision });
    assert.equal(edited.kind, 'ready');
    assert.equal(edited.revision, 'version:17', 'Drive has not moved its version yet');
    assert.notEqual(edited.viewRevision, page.viewRevision);
    assert.notEqual(edited.media[0].handle, page.media[0].handle, 'an edited document\'s images get new addresses');
    assert.match(new TextDecoder().decode(edited.markdown), /Edited now/);
    // files.get, the revision check, documents.get, the version again; the folders are remembered.
    assert.equal(googleCalls(drive).length - before, 4);
  });

  test('the engine keeps a ready page\'s viewRevision and refuses an empty or oversized one', async () => {
    const { t, id } = tree();
    const { session, op } = await open(t);
    const raw = await session.readItem({ nativeId: id, pageId: 'lesson-ru' }, op);
    const expected = { nativeId: id, pageId: 'lesson-ru' };
    assert.equal(ok(validators.validateItemResult(raw, expected), 'kept').viewRevision, raw.viewRevision);
    const { viewRevision: _dropped, ...without } = raw;
    assert.equal('viewRevision' in ok(validators.validateItemResult(without, expected), 'absent'), false);
    for (const viewRevision of ['', 'x'.repeat(1001), 7]) {
      assert.equal(validators.validateItemResult({ ...raw, viewRevision }, expected).ok, false);
    }
  });

  test('without a known view revision a known Drive version alone is never `unchanged`', async () => {
    const { t, id } = tree();
    const { session, drive, op } = await open(t);
    await read(session, op, id);
    const fullReads = drive.docReads().length;
    const page = await read(session, op, id, { knownRevision: 'version:17', knownReadAt: Date.now() });
    assert.equal(page.kind, 'ready');
    assert.equal(drive.docReads().length - fullReads, 1, 'one content read, no revision check');
    const foreign = await read(session, op, id, { knownRevision: 'version:17', knownViewRevision: 'other:mark' });
    assert.equal(foreign.kind, 'ready', 'a view revision this plugin did not give is not checked');
  });

  test('openMedia serves the image of a handle; another document or an unknown handle is refused', async () => {
    const { t, id } = tree();
    const { session, op } = await open(t);
    const page = await read(session, op, id);
    const media = ok(validators.validateMediaResult(await session.openMedia({ nativeId: id, handle: page.media[0].handle }, op)), 'openMedia');
    assert.equal(media.kind, 'ready');
    assert.equal(media.mediaType, 'image/png');
    assert.deepEqual([...media.bytes], [...PNG]);
    for (const request of [{ nativeId: 'otherDocument000000000', handle: page.media[0].handle }, { nativeId: id, handle: 'view:unknown' }]) {
      const refused = await session.openMedia(request, op);
      assert.equal(refused.kind, 'error');
      assert.equal(refused.diagnostic.code, 'SOURCE_ITEM_MISSING');
    }
  });

  test('a document outside the folder, a Markdown file, a trashed document and `docs: skip` are missing', async () => {
    const { t, id, outside, markdown } = tree();
    const { session, op } = await open(t);
    for (const nativeId of [outside, markdown, 'noSuchFile000000000000']) {
      assert.equal((await read(session, op, nativeId)).kind, 'missing', nativeId);
    }
    t.files[id].trashed = true;
    assert.equal((await read(session, op, id)).kind, 'missing');
    t.files[id].trashed = false;
    const skip = await open(t, settingsFor({ identity: 'file-id' }));
    assert.equal((await read(skip.session, skip.op, id)).kind, 'missing');
  });

  test('a change while the document is read is SOURCE_CHANGED, never newer content under the old version', async () => {
    const { t, id } = tree();
    const { session, op } = await open(t);
    t.onRequest = (request) => {
      if (request.url.includes('docs.googleapis.com')) t.files[id].version = '18';
    };
    const page = await read(session, op, id);
    assert.equal(page.kind, 'error');
    assert.equal(page.diagnostic.code, 'SOURCE_CHANGED');
  });

  test('a document with several tabs needs a tab; a named tab is read', async () => {
    const { t, id } = tree();
    const doc = lessonDoc();
    doc.tabs.push({ tabProperties: { tabId: 't.1', title: 'Second' }, documentTab: { body: { content: [] } } });
    t.files[id].doc = doc;
    const { session, op } = await open(t);
    const page = await read(session, op, id);
    assert.equal(page.kind, 'error');
    assert.equal(page.diagnostic.code, 'SOURCE_UNSUPPORTED');
    assert.equal((await read(session, op, id, { tab: 't.0' })).kind, 'ready');
    assert.equal((await read(session, op, id, { tab: 't.9' })).kind, 'error');
  });

  test('statItem: one files.get gives the revision as a sync records it and whether it is viewable', async () => {
    const { t, id, markdown } = tree();
    const { session, drive, op } = await open(t);
    const stat = async (nativeId) =>
      ok(validators.validateItemStat(await session.statItem({ nativeId }, op), { nativeId }), 'statItem');
    const before = googleCalls(drive).length;
    assert.deepEqual(await stat(id), { kind: 'current', nativeId: id, revision: 'version:17', viewable: true });
    assert.equal(googleCalls(drive).length - before, 1, 'one files.get');
    const md5 = createHash('md5').update(t.files[markdown].bytes).digest('hex');
    const file = { kind: 'current', nativeId: markdown, revision: `md5:${md5}`, viewable: false };
    assert.deepEqual(await stat(markdown), file);
    assert.equal((await stat('noSuchFile000000000000')).kind, 'missing');
    const skip = await open(t, settingsFor({ identity: 'file-id' }));
    assert.equal((await skip.session.statItem({ nativeId: id }, skip.op)).viewable, false, '`docs: skip`');
    assert.equal((await read(session, op, id)).observed.drive_mime, DOC_MIME, 'a view records the type');
  });
});
