// `authors.locate` of a document of a google-drive-markdown source asks Drive now (locate-now.ts): one
// files.get tells a Google Docs document from a Markdown file (both are `….md` in the snapshot) and whether
// it changed since the last sync. Drive that does not answer leaves the answer to the last sync.
//
// The site is test/core/authors-view-site.js (fake Google over loopback HTTPS). Its `docs` source gets a
// selected snapshot written here; its document feeds page p000, which is published with the same digest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { locatePages } from '../../dist/core/authors/locate-run.js';
import { readManifest, readSelection } from '../../dist/sources/snapshots.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { authorsViewSite } from './authors-view-site.js';
import { asRole } from './helpers.js';

const ZERO = `sha256:${'0'.repeat(64)}`;
const NOTES = '# Notes\n\nPlain Markdown.\n';
const md5 = (text) => createHash('md5').update(text).digest('hex');

/** An item of the `docs` snapshot, as a sync of an older build recorded it (no `drive_mime`). */
function item(nativeId, pageId, document, revision, digest, observed = {}) {
  const locations = { kind: 'identity', file: document };
  const recorded = { drive_file: nativeId, drive_revision: revision, ...observed };
  return {
    native_id: nativeId,
    page_id: pageId,
    path: `/lessons/${pageId}`,
    document,
    revision,
    digest,
    locations,
    observed: recorded,
  };
}

/** Writes a selected snapshot of the `docs` source with `items`. */
async function selectDocsSnapshot(stateDir, items) {
  const snapshot = `ss_${'a'.repeat(32)}`;
  const dir = path.join(stateDir, 'sources', 'docs');
  await mkdir(path.join(dir, 'snapshots', snapshot), { recursive: true });
  const manifest = {
    schema: 'source-snapshot/1',
    site: 'any',
    source: 'docs',
    plugin: 'google-drive-markdown',
    packageVersion: '1.0.0',
    normalizationVersion: 'google-drive-markdown/1',
    config_digest: ZERO,
    consistency: 'observed-current',
    revision: null,
    binding: null,
    items,
    files: {},
    diagnostics: { warnings: 0 },
    created_at: new Date().toISOString(),
  };
  await writeFile(path.join(dir, 'snapshots', snapshot, 'manifest.json'), JSON.stringify(manifest));
  const at = new Date().toISOString();
  const selection = {
    schema: 'source-selection/1',
    source: 'docs',
    snapshot,
    config_digest: ZERO,
    sequence: 1,
    selected_at: at,
  };
  await writeFile(path.join(dir, 'selected.json'), JSON.stringify(selection));
}

/** The digest the published page p000 was built from (the cli-push source's item). */
async function publishedDigest(stateDir) {
  const site = { stateDir };
  const selection = await readSelection(site, 'content');
  const manifest = await readManifest(site, 'content', selection.snapshot);
  return manifest.items.find((one) => one.page_id === 'p000').digest;
}

describe('authors.locate asks Drive about a Google Drive document', { timeout: 300_000, skip: SKIP_STORE }, () => {
  let f;
  let notes;
  const grant = asRole('acme', 'admin');
  const locate = async (document) => (await locatePages(f.runtime, grant, { document }, f.seams)).matches;
  const fileGets = (id) => f.google.hits.filter((hit) => hit.path.startsWith(`/drive/v3/files/${id}?`)).length;

  before(async () => {
    f = await authorsViewSite({ latencyMs: 20 });
    notes = f.tree.add('notes/en.md', NOTES);
    const digest = await publishedDigest(f.s.stateDir);
    const gestures = item(f.ids.gestures, 'p000', 'gestures/ru.md', 'version:17', digest);
    const markdown = item(notes, 'p001', 'notes/en.md', `md5:${md5(NOTES)}`, ZERO, { drive_mime: 'text/markdown' });
    await selectDocsSnapshot(f.s.stateDir, [gestures, markdown]);
  });
  after(async () => {
    await f?.close();
  });

  test('a Google Docs document recorded as ….md is a document: its view, nothing newer than live', async () => {
    const before = fileGets(f.ids.gestures);
    const [match, ...more] = await locate(f.ids.gestures);
    assert.equal(more.length, 0);
    assert.deepEqual(match.source, {
      id: 'docs',
      plugin: 'google-drive-markdown',
      kind: 'google-docs',
      document: f.ids.gestures,
    });
    assert.equal(match.sourceChecked, true);
    assert.equal(match.editUrl, `https://docs.google.com/document/d/${f.ids.gestures}/edit`);
    assert.equal(match.viewUrl, `http://lessons.preview.test/_foliwake/view/${f.ids.gestures}`);
    assert.equal(match.differs, 'none');
    assert.equal(fileGets(f.ids.gestures) - before, 1, 'one files.get');
  });

  test('a Markdown file stays a Drive Markdown file, without a view', async () => {
    const [match] = await locate(notes);
    assert.equal(match.source.kind, 'drive-markdown');
    assert.equal(match.sourceChecked, true);
    assert.equal(match.viewUrl, null);
    assert.equal(match.editUrl, `https://drive.google.com/file/d/${notes}/view`);
  });

  test('the document edited after the last sync: the source is newer', async () => {
    f.tree.files[f.ids.gestures].version = '18';
    const [match] = await locate(f.ids.gestures);
    assert.equal(match.sourceChecked, true);
    assert.equal(match.differs, 'source');
  });

  test('Drive does not answer: within the timeout, the answer of the last sync', async () => {
    f.tree.fail = [(req) => (req.url.includes('/drive/v3/files/') ? new Promise(() => {}) : undefined)];
    const started = performance.now();
    const [doc] = await locate(f.ids.gestures);
    const [file] = await locate(notes);
    const tookMs = performance.now() - started;
    f.tree.fail = [];
    assert.equal(doc.sourceChecked, false);
    assert.equal(doc.differs, 'none', 'version 18 is not known without Drive');
    assert.equal(doc.source.kind, 'google-docs', 'a Drive version is a document');
    assert.notEqual(doc.viewUrl, null);
    assert.equal(file.sourceChecked, false);
    assert.equal(file.source.kind, 'drive-markdown', 'the type its sync recorded');
    assert.ok(tookMs < 6_000, `two locates took ${Math.round(tookMs)} ms`);
  });
});
