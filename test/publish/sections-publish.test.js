// Sections in preview and publication: the default comes from the code release, the effective
// dialect is recorded in the entry and covered by entryDigest, entries are compared before they
// are kept, code that changes the default on a site with live pages is refused, and a site with
// Google Docs or Drupal sources cannot set blocks-v3 as its default.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { composeReleasePage } from '@foliwake/release-formats/release-page';
import { parsePack } from '../../dist/content/pack.js';
import { comparePages } from '../../dist/core/content/changes.js';
import { readLiveSiteBlocks } from '../../dist/operations/site-content.js';
import { HTML_CONTRACT, entryDigest } from '../../dist/publish/records.js';
import { entryDialectChanged } from '../../dist/publish/dialects.js';
import { pinSnapshot } from '../../dist/publish/snapshot.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, git, live, makeWorkspace, open, readJson, writeContent } from './helpers.js';

after(cleanupAll);

const TIP = { label: { ru: 'Совет' }, fields: [{ name: 'title', type: 'heading', level: 3 }] };
const ONE_BLOCK = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { tip: TIP } })).pack;
const V3 = 'version: 1\nauthoring: blocks-v3\n';
const V1 = 'version: 1\nauthoring: blocks-v1\n';
const plainPage = (id, text = 'Text.', front = '') => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n${front}---\n# ${id}\n\n${text}\n`;

async function commitSiteFile(ws, text) {
  await writeFile(path.join(ws, 'site.yaml'), text);
  git(ws, 'add', 'site.yaml');
  commitCode(ws, 'site.yaml');
}

/** A workspace whose first code release has this site.yaml (null: none), initialized. */
async function site(t, siteFile, options = {}) {
  const ws = await makeWorkspace();
  if (siteFile !== null) await commitSiteFile(ws, siteFile);
  const store = createMemoryStore();
  const publisher = await open(ws, store, options);
  t.after(() => publisher.close());
  const init = await publisher.init({ requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(init.state), JSON.stringify(init));
  return { ws, store, publisher };
}

async function prepareWith(ws, publisher, text) {
  await commitSiteFile(ws, text);
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  return prepared.codeRelease;
}

async function publishPages(publisher, ids) {
  const published = await publisher.publish({ pages: ids, requestedBy: 'test' });
  assert.equal(published.state, 'committed', JSON.stringify(published));
}

async function liveEntry(store, pagePath) {
  return (await live(store)).cr.entries[pagePath];
}

async function bodyOf(store, entry) {
  const hex = entry.body.replace('sha256:', '');
  const blob = await store.get(`blobs/sha256/${hex}`);
  return blob.body.toString('utf8');
}

test('every contract 2 entry records its effective dialect, null for none', async (t) => {
  const { ws, store, publisher } = await site(t, null);
  await writeContent(ws, 'plain.md', plainPage('plain'));
  await writeContent(ws, 'old.md', plainPage('old', 'Text.', 'authoring: blocks-v1\n'));
  await publishPages(publisher, ['plain', 'old']);
  assert.equal((await liveEntry(store, '/plain')).metadata.authoring, null);
  assert.equal((await liveEntry(store, '/old')).metadata.authoring, 'blocks-v1');
});

test('plain pages naming v1 and v2 differ by entry digest although their HTML is the same', async (t) => {
  const ws = await makeWorkspace();
  const compile = async (front) => {
    await writeContent(ws, 'p.md', plainPage('p', 'Text.', front));
    const snapshot = await pinSnapshot({ cwd: ws, contentRoot: path.join(ws, 'content'), pageIds: ['p'], compilation: { htmlContract: 2, codeRelease: `cd_${'a'.repeat(64)}`, pack: ONE_BLOCK, templates: null, authoring: null } });
    t.after(() => snapshot.dispose());
    return snapshot.prepareEntry(snapshot.site.pages.find((candidate) => candidate.id === 'p'));
  };
  const one = await compile('authoring: blocks-v1\n');
  const two = await compile('authoring: blocks-v2\n');
  assert.equal(one.entry.body, two.entry.body);
  assert.notEqual(entryDigest(one.entry, 2), entryDigest(two.entry, 2));
});

test('a page that names blocks-v3 on a site with no default records it and has sections', async (t) => {
  const { ws, store, publisher } = await site(t, null);
  await writeContent(ws, 'p.md', plainPage('p', 'A\n\n---\n\nB', 'authoring: blocks-v3\n'));
  await publishPages(publisher, ['p']);
  const entry = await liveEntry(store, '/p');
  assert.equal(entry.metadata.authoring, 'blocks-v3');
  assert.match(await bodyOf(store, entry), /^<section data-section>/);
});

test('with a default every new entry records the effective dialect, also a page with no blocks and a page that opts out', async (t) => {
  const { ws, store, publisher } = await site(t, V3);
  await writeContent(ws, 'on.md', plainPage('on', 'A\n\n---\n\nB'));
  await writeContent(ws, 'off.md', plainPage('off', 'A\n\n---\n\nB', 'authoring: blocks-v1\n'));
  await publishPages(publisher, ['on', 'off']);
  const on = await liveEntry(store, '/on');
  const off = await liveEntry(store, '/off');
  assert.equal(on.metadata.authoring, 'blocks-v3');
  assert.equal(off.metadata.authoring, 'blocks-v1');
  assert.equal(((await bodyOf(store, on)).match(/<section data-section/g) ?? []).length, 2);
  assert.doesNotMatch(await bodyOf(store, off), /data-section/);
});

test('preview reads the default from the code release, not the working directory', async (t) => {
  const { ws, store, publisher } = await site(t, null);
  await writeContent(ws, 'p.md', plainPage('p', 'A\n\n---\n\nB'));
  await writeFile(path.join(ws, 'site.yaml'), V3); // not committed, not in any release
  const previewed = await publisher.preview({ requestedBy: 'test' });
  assert.equal(previewed.state, 'done', JSON.stringify(previewed));
  const version = await publisher.previewVersion();
  const sr = await readJson(store, `preview/site-releases/${version.site_release}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  assert.equal(cr.entries['/p'].metadata.authoring, null);
  assert.equal(previewed.state, 'done');
});

test('the same source under different defaults is not reused: equal HTML, different entries', async (t) => {
  const ws = await makeWorkspace();
  await writeContent(ws, 'p.md', plainPage('p'));
  const compile = async (authoring) => {
    const snapshot = await pinSnapshot({
      cwd: ws,
      contentRoot: path.join(ws, 'content'),
      pageIds: ['p'],
      compilation: { htmlContract: HTML_CONTRACT, codeRelease: `cd_${'a'.repeat(64)}`, pack: ONE_BLOCK, templates: null, authoring },
    });
    t.after(() => snapshot.dispose());
    const page = snapshot.site.pages.find((candidate) => candidate.id === 'p');
    return snapshot.prepareEntry(page);
  };
  const noDefault = await compile(null);
  const legacyDefault = await compile('blocks-v1');
  const otherDefault = await compile('blocks-v2');
  assert.equal(noDefault.entry.body, legacyDefault.entry.body, 'the HTML is the same');
  assert.equal(legacyDefault.entry.body, otherDefault.entry.body, 'the HTML is the same');
  assert.equal(noDefault.entry.source_digest, legacyDefault.entry.source_digest, 'the source is the same');
  assert.equal(noDefault.entry.metadata.authoring, null);
  assert.equal(legacyDefault.entry.metadata.authoring, 'blocks-v1');
  assert.equal(otherDefault.entry.metadata.authoring, 'blocks-v2');
  assert.notEqual(entryDigest(noDefault.entry, 2), entryDigest(legacyDefault.entry, 2));
  assert.notEqual(entryDigest(legacyDefault.entry, 2), entryDigest(otherDefault.entry, 2));
});

test('promoting code that changes the default is refused on a site with live pages; live is unchanged', async (t) => {
  const { ws, store, publisher } = await site(t, null);
  await writeContent(ws, 'p.md', plainPage('p'));
  await publishPages(publisher, ['p']);
  const before = await live(store);
  const v3 = await prepareWith(ws, publisher, V3);
  const refused = await publisher.promoteCode({ codeRelease: v3, requestedBy: 'test' });
  assert.equal(refused.code, 'AUTHORING_DEFAULT_CHANGED', JSON.stringify(refused));
  assert.match(refused.message, /whole-site rebuild/);
  assert.equal((await live(store)).ref.site_release, before.ref.site_release);
});

test('removing or changing the default is refused the same way; code keeping it goes live', async (t) => {
  const { ws, publisher } = await site(t, V3);
  await writeContent(ws, 'p.md', plainPage('p'));
  await publishPages(publisher, ['p']);
  const removed = await prepareWith(ws, publisher, 'version: 1\n');
  assert.equal((await publisher.promoteCode({ codeRelease: removed, requestedBy: 'test' })).code, 'AUTHORING_DEFAULT_CHANGED');
  const changed = await prepareWith(ws, publisher, V1);
  assert.equal((await publisher.promoteCode({ codeRelease: changed, requestedBy: 'test' })).code, 'AUTHORING_DEFAULT_CHANGED');
  await writeFile(path.join(ws, 'site.yaml'), V3);
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* same default */\n`);
  git(ws, 'add', 'site.yaml');
  commitCode(ws, 'same default');
  const same = await publisher.prepareCode({ requestedBy: 'test' });
  const promoted = await publisher.promoteCode({ codeRelease: same.codeRelease, requestedBy: 'test' });
  assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
});

test('a code-only rollback across a default change is refused', async (t) => {
  const { ws, store, publisher } = await site(t, null);
  const { sr: first } = await live(store);
  const v3 = await prepareWith(ws, publisher, V3);
  const promoted = await publisher.promoteCode({ codeRelease: v3, requestedBy: 'test' });
  assert.equal(promoted.state, 'committed', 'no live pages yet: allowed');
  await writeContent(ws, 'p.md', plainPage('p'));
  await publishPages(publisher, ['p']);
  const refused = await publisher.rollbackCode({ to: first.code_release, requestedBy: 'test' });
  assert.equal(refused.code, 'AUTHORING_DEFAULT_CHANGED', JSON.stringify(refused));
});

test('kept entries are compared: a selected preview on code with another default refuses an older entry', async (t) => {
  const { ws, publisher } = await site(t, null);
  await writeContent(ws, 'a.md', plainPage('a'));
  await writeContent(ws, 'b.md', plainPage('b'));
  await publishPages(publisher, ['a', 'b']);
  const v3 = await prepareWith(ws, publisher, V3);
  const selected = await publisher.preview({ pages: ['a'], compilationCode: v3, requestedBy: 'test' });
  assert.equal(selected.code, 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(selected));
  assert.match(selected.message, /"b"/);
  const full = await publisher.preview({ compilationCode: v3, requestedBy: 'test' });
  assert.equal(full.state, 'done', JSON.stringify(full));
});

test('kept entries are compared: an entry recorded under a default is refused when the code has none', async (t) => {
  const { ws, publisher } = await site(t, V3);
  await writeContent(ws, 'a.md', plainPage('a'));
  await writeContent(ws, 'b.md', plainPage('b'));
  await publishPages(publisher, ['a', 'b']);
  const none = await prepareWith(ws, publisher, 'version: 1\n');
  const selected = await publisher.preview({ pages: ['a'], compilationCode: none, requestedBy: 'test' });
  assert.equal(selected.code, 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(selected));
});

test('a page that names its dialect is kept across defaults when its entry records that dialect', async (t) => {
  const { ws, publisher } = await site(t, V3);
  await writeContent(ws, 'a.md', plainPage('a'));
  await writeContent(ws, 'named.md', plainPage('named', 'Text.', 'authoring: blocks-v1\n'));
  await publishPages(publisher, ['a', 'named']);
  const none = await prepareWith(ws, publisher, 'version: 1\n');
  await writeContent(ws, 'a.md', plainPage('a', 'Edited.'));
  const selected = await publisher.preview({ pages: ['a'], compilationCode: none, requestedBy: 'test' });
  assert.equal(selected.state, 'done', JSON.stringify(selected));
});

test('a kept entry agrees only with the dialect it records; an entry without the record never does', () => {
  const unrecorded = { page_id: 'named', metadata: {} };
  assert.equal(entryDialectChanged(unrecorded, { site_default: null, page_dialects: { named: null } }), true);
  const none = { page_id: 'p', metadata: { authoring: null } };
  assert.equal(entryDialectChanged(none, { site_default: null, page_dialects: { p: null } }), false);
  assert.equal(entryDialectChanged(none, { site_default: null, page_dialects: { p: 'blocks-v1' } }), true);
  assert.equal(entryDialectChanged(none, { site_default: 'blocks-v3', page_dialects: {} }), true);
});

test('adding a dialect to the source of an unselected page is compared with the one its entry records', async (t) => {
  const { ws, publisher } = await site(t, V3);
  await writeContent(ws, 'a.md', plainPage('a'));
  await writeContent(ws, 'b.md', plainPage('b'));
  await publishPages(publisher, ['a', 'b']);
  await writeContent(ws, 'b.md', plainPage('b', 'Text.', 'authoring: blocks-v1\n'));
  const selected = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  assert.equal(selected.code, 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(selected));
  assert.match(selected.message, /"b"/);
  await writeContent(ws, 'b.md', plainPage('b', 'Text.', 'authoring: blocks-v3\n'));
  const same = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  assert.equal(same.state, 'done', `naming the dialect it has changes nothing: ${JSON.stringify(same)}`);
});

test('an entry with no source is kept only when its recorded dialect is the default of the code', async (t) => {
  const { ws, publisher } = await site(t, V3);
  await writeContent(ws, 'a.md', plainPage('a'));
  await writeContent(ws, 'same.md', plainPage('same'));
  await publishPages(publisher, ['a', 'same']);
  await rm(path.join(ws, 'content', 'same.md'));
  const kept = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  assert.equal(kept.state, 'done', JSON.stringify(kept));

  await writeContent(ws, 'opted-out.md', plainPage('opted-out', 'Text.', 'authoring: blocks-v1\n'));
  await publishPages(publisher, ['opted-out']);
  await rm(path.join(ws, 'content', 'opted-out.md'));
  const unknown = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  assert.equal(unknown.code, 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(unknown));
  assert.match(unknown.message, /"opted-out"/);
  assert.match(unknown.message, /unpublish/);
});

test('a selected preview on an unchanged default keeps the other entries', async (t) => {
  const { ws, publisher } = await site(t, V3);
  await writeContent(ws, 'a.md', plainPage('a'));
  await writeContent(ws, 'b.md', plainPage('b'));
  await publishPages(publisher, ['a', 'b']);
  const selected = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  assert.equal(selected.state, 'done', JSON.stringify(selected));
});

const IMAGE_IN_METADATA = '---\nid: meta\npath: /meta\ntitle: meta\n---\n:::section-metadata\n\nnote: ![x](missing.png)\n\n:::\n\n# meta\n';

async function draftState(ws, store, pageId) {
  const { rows } = await comparePages({ cwd: ws, contentRoot: path.join(ws, 'content'), store });
  return rows.find((row) => row.id === pageId)?.state;
}

test('drafts read pages with the default of live code, as publication will', async (t) => {
  const { ws, store } = await site(t, V3);
  await writeContent(ws, 'meta.md', IMAGE_IN_METADATA);
  assert.equal(await draftState(ws, store, 'meta'), 'new');
});

test('drafts read pages with the block definitions of live code', async (t) => {
  const ws = await makeWorkspace();
  await mkdir(path.join(ws, 'components', 'tip'), { recursive: true });
  await writeFile(path.join(ws, 'components', 'tip', 'tip.json'), JSON.stringify(TIP));
  await writeFile(path.join(ws, 'components', 'tip', 'tip.css'), '');
  git(ws, 'add', 'components/tip');
  commitCode(ws, 'tip');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  await writeContent(ws, 'b.md', '---\nid: b\npath: /b\ntitle: b\nauthoring: blocks-v2\n---\n# b\n\n:::tip\n\n### Hello\n\n:::\n');
  assert.equal(await draftState(ws, store, 'b'), 'new');
});

test('with no live release drafts use the site code in the working directory', async () => {
  const ws = await makeWorkspace();
  await commitSiteFile(ws, V3);
  await writeContent(ws, 'meta.md', IMAGE_IN_METADATA);
  assert.equal(await draftState(ws, createMemoryStore(), 'meta'), 'new');
  assert.equal(await draftState(ws, null, 'meta'), 'new');
});

test('a site with Google Docs or Drupal sources cannot set blocks-v3 as its default', async (t) => {
  for (const plugin of ['google-docs', 'drupal']) {
    const ws = await makeWorkspace();
    await commitSiteFile(ws, V3);
    const publisher = await open(ws, createMemoryStore(), { sourcePlugins: ['local-markdown', plugin] });
    t.after(() => publisher.close());
    const refused = await publisher.init({ requestedBy: 'test' });
    assert.equal(refused.code, 'CODE_RELEASE_INVALID', JSON.stringify(refused));
    assert.match(refused.message, new RegExp(`blocks-v3.*${plugin}`));
  }
});

test('those sources may have no default or an older one, and stored code with blocks-v3 is refused at promotion', async (t) => {
  const { ws, store, publisher } = await site(t, null, { sourcePlugins: ['google-docs'] });
  const older = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(older.state, 'done', JSON.stringify(older));
  const unbound = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
  t.after(() => unbound.close());
  await commitSiteFile(ws, V3);
  const stored = await unbound.prepareCode({ requestedBy: 'test' });
  assert.equal(stored.state, 'done', 'prepared by a publisher with no such sources');
  const refused = await publisher.promoteCode({ codeRelease: stored.codeRelease, sourceRevision: stored.sourceRevision, requestedBy: 'test' });
  assert.equal(refused.code, 'CODE_RELEASE_INVALID', JSON.stringify(refused));
  assert.match(refused.message, /google-docs/);
  await commitSiteFile(ws, V1);
  const allowed = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(allowed.state, 'done', JSON.stringify(allowed));
});

test('a sync reads the default of the live code release', async (t) => {
  const { store } = await site(t, V3);
  assert.equal((await readLiveSiteBlocks(store)).authoringDefault, 'blocks-v3');
  const none = await site(t, null);
  assert.equal((await readLiveSiteBlocks(none.store)).authoringDefault, undefined);
});

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end();
  });
}

const TIP_PAGE = `---
id: tip
path: /tip
title: Tip
lang: ru
---

:::section-metadata

style: hero dark
id: top

:::

# Tip

:::tip

### Смотрите

:::

---

Next.
`;

test('a block inside a section gets its assets, and both the full page and the plain body are correct', async (t) => {
  const ws = await makeWorkspace();
  await mkdir(path.join(ws, 'components', 'tip'), { recursive: true });
  await writeFile(path.join(ws, 'components', 'tip', 'tip.json'), JSON.stringify(TIP));
  await writeFile(path.join(ws, 'components', 'tip', 'tip.css'), '[data-component="tip"] { border: 1px solid; }\n');
  await editFile(ws, 'components/components.json', (text) => {
    const descriptor = JSON.parse(text);
    descriptor.components.tip = { css: true, js: false };
    return `${JSON.stringify(descriptor, null, 2)}\n`;
  });
  await commitSiteFile(ws, V3);
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  await writeContent(ws, 'tip.md', TIP_PAGE);
  await publishPages(publisher, ['tip']);
  const { sr } = await live(store);
  const entry = await liveEntry(store, '/tip');
  assert.deepEqual(entry.metadata.components, ['tip']);
  assert.ok(entry.metadata.blocks.tip);
  assert.equal(entry.metadata.compiled_with, sr.code_release);

  const expectedBody = '<section data-section id="top" data-section-style="hero dark">\n<h1>Tip</h1>\n<div data-component="tip" class="tip">\n<h3 data-field="title">Смотрите</h3>\n</div>\n</section>\n<section data-section>\n<p>Next.</p>\n</section>';
  const body = await bodyOf(store, entry);
  assert.equal(body, expectedBody);

  const descriptor = await readJson(store, `code/${sr.code_release}/components/components.json`);
  const shell = await readJson(store, `code/${sr.code_release}/shell.json`);
  const full = composeReleasePage({ entry, codeBase: `/code/${sr.code_release}/`, shell, htmlContract: 1, body: Buffer.from(body), env: 'live', descriptor });
  assert.ok(full.includes(`<main>\n${expectedBody}\n</main>`));
  assert.ok(full.includes(`components/tip/tip.css" data-component-css="tip"`));

  const server = await startOrigin({ port: 0, store, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const page = await get(port, '/tip');
  assert.equal(page.status, 200);
  assert.ok(page.body.includes(expectedBody));
  assert.ok(page.body.includes('data-component-css="tip"'));
  const plain = await get(port, '/tip.plain.html');
  assert.equal(plain.status, 200);
  assert.equal(plain.body, expectedBody);
});
