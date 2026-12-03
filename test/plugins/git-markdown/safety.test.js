// Unsupported inputs and the connector's selection policy: Git LFS pointers,
// submodules (and images inside them), symbolic links (and images behind
// them), hidden paths (excluded required images are explicit errors), path
// escapes, byte-exact paths (case, Unicode normalization), unsafe names.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateGeneratedPage } from '../../../dist/sources/plugin-helpers.js';
import { LFS, PNG, makeOp, open, page, readMedia, readPage, scanAll } from './helpers.js';

const GH = { repository: 'https://github.com/acme/content', branch: 'main' };
const codeOf = (r) => (r.kind === 'error' ? r.diagnostic.code : r.kind);

test('Git LFS pointers are rejected explicitly (pages and images)', async () => {
  const { session } = await open({ 'lfs.md': LFS, 'p.md': page('p', 'P', '![x](big.png)'), 'big.png': LFS, '.gitattributes': '*.png filter=lfs diff=lfs merge=lfs -text\n' }, GH);
  const { handle, items } = await scanAll(session);
  const lfs = items.find((i) => i.nativeId === 'file:lfs.md');
  assert.ok(lfs, 'the LFS page is listed (reported), not dropped');
  const r = await readPage(session, handle, lfs, 'lfs');
  assert.equal(r.kind, 'error');
  assert.equal(r.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.match(r.diagnostic.message, /LFS/);
  await readPage(session, handle, items.find((i) => i.nativeId === 'p'));
  const m = await readMedia(session, handle, 'p', 'big.png');
  assert.equal(m.kind, 'error');
  assert.equal(m.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.equal(m.diagnostic.nativeId, 'p');
  assert.match(m.diagnostic.message, /LFS/);
});

test('submodules: never fetched; an unreferenced one is a logged warning, an image inside one is an error tied to the page', async () => {
  const { session } = await open({
    'a.md': page('a1', 'A', '![x](vendor/docs/img.png) ![y](vendor/docs) ![z](ok.png)'),
    'ok.png': PNG,
    'vendor/docs': { gitlink: '4'.repeat(40) },
    'other/sub': { gitlink: '5'.repeat(40) },
    '.gitmodules': '[submodule "vendor/docs"]\n\tpath = vendor/docs\n\turl = https://github.com/acme/docs\n',
  }, GH);
  const op = makeOp();
  const { handle, items } = await scanAll(session, { op });
  assert.deepEqual(items.map((i) => i.nativeId), ['a1'], 'a submodule is not a page');
  assert.ok(op.logger.lines.some((l) => /^warn .*vendor\/docs is a Git submodule; it is not read/.test(l)), op.logger.lines.join('\n'));
  assert.ok(op.logger.lines.some((l) => /^warn .*other\/sub is a Git submodule/.test(l)));
  const a = await readPage(session, handle, items[0]);
  assert.deepEqual(a.media.map((m) => m.handle).sort(), ['ok.png', 'vendor/docs/img.png'], 'references without an image suffix are left to the engine');
  const inside = await readMedia(session, handle, 'a1', 'vendor/docs/img.png');
  assert.equal(inside.kind, 'error');
  assert.equal(inside.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.match(inside.diagnostic.message, /inside the Git submodule vendor\/docs; submodules are not read/);
  assert.equal(inside.diagnostic.nativeId, 'a1');
  assert.equal(inside.diagnostic.origin.file, 'a.md');
  assert.equal(codeOf(await readMedia(session, handle, 'a1', 'ok.png')), 'ready');
});

test('symbolic links: Markdown links are error items; image links and paths through a linked folder are never followed', async () => {
  const { session } = await open({
    'real.png': PNG,
    'p.md': page('p', 'P', '![a](link.png) ![b](escape/secret.png) ![c](real.png)'),
    'link.png': { symlink: 'real.png' },
    escape: { symlink: '/etc' },
    'linked.md': { symlink: 'p.md' },
  }, GH);
  const { handle, items } = await scanAll(session);
  assert.deepEqual(items.map((i) => i.nativeId).sort(), ['link:linked.md', 'p']);
  const linked = await readPage(session, handle, items.find((i) => i.nativeId === 'link:linked.md'), 'linked');
  assert.equal(linked.kind, 'error');
  assert.equal(linked.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.match(linked.diagnostic.message, /symbolic link/);
  await readPage(session, handle, items.find((i) => i.nativeId === 'p'));
  const link = await readMedia(session, handle, 'p', 'link.png');
  assert.equal(link.diagnostic.code, 'CONTENT_IMAGE_NOT_FOUND');
  assert.match(link.diagnostic.message, /is a symbolic link; links are not followed/);
  const escape = await readMedia(session, handle, 'p', 'escape/secret.png');
  assert.equal(escape.diagnostic.code, 'CONTENT_IMAGE_NOT_FOUND');
  assert.match(escape.diagnostic.message, /goes through the symbolic link escape/);
  assert.equal(codeOf(await readMedia(session, handle, 'p', 'real.png')), 'ready');
});

test('hidden paths (connector policy): not downloaded, not pages; a hidden image a page needs is an explicit page error (engine rule CONTENT_IMAGE_PATH), never silently dropped', async () => {
  const body = '![a](.assets/a.png) ![b](img/.b.png) ![c](img/c.png)';
  const { session, requests } = await open({ 'p.md': page('p', 'P', body), '.assets/a.png': PNG, 'img/.b.png': PNG, 'img/c.png': PNG }, GH);
  assert.deepEqual(requests[0].include, { extensions: ['.md', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif'], hidden: false });
  const { handle, items } = await scanAll(session);
  const p = await readPage(session, handle, items[0]);
  // The engine's own image rules (imageReferences) never make a hidden path a media handle …
  assert.deepEqual(p.media.map((m) => m.handle), ['img/c.png']);
  assert.equal(codeOf(await readMedia(session, handle, 'p', '.assets/a.png')), 'SOURCE_INVALID_OUTPUT', 'a hidden path is never an issued handle');
  // … and the engine's page validation (the same processPage the sync runs) refuses the page with an explicit error per reference.
  const diagnostics = await validateGeneratedPage(p.markdown, p.document, { media: { 'img/c.png': PNG } });
  const hidden = diagnostics.filter((d) => d.severity === 'error');
  assert.deepEqual(hidden.map((d) => d.code), ['CONTENT_IMAGE_PATH', 'CONTENT_IMAGE_PATH']);
  assert.ok(hidden.every((d) => /hidden file or directory/.test(d.message)));
  assert.equal(codeOf(await readMedia(session, handle, 'p', 'img/c.png')), 'ready');
});

test('path escapes: "..", absolute and URL references never become media handles; foreign handles are refused', async () => {
  const { session } = await open({ 'help/p.md': page('p', 'P', '![a](../../../etc/passwd.png) ![b](/etc/hosts.png) ![c](https://evil.example/x.png) ![d](file:///etc/x.png) ![e](../ok.png)'), 'ok.png': PNG }, { ...GH, subfolder: 'help' });
  const { handle, items } = await scanAll(session);
  const p = await readPage(session, handle, items[0]);
  for (const m of p.media) assert.ok(!m.handle.startsWith('/') && !m.handle.split('/').includes('..'), `escaping handle ${m.handle}`);
  assert.ok(!p.media.some((m) => m.handle === 'ok.png'), '`../ok.png` leaves the folder: not part of this source');
  for (const evil of ['../ok.png', '../../../etc/passwd.png', '/etc/hosts.png']) assert.equal(codeOf(await readMedia(session, handle, 'p', evil)), 'SOURCE_INVALID_OUTPUT', evil);
});

test('byte-exact paths: case and Unicode normalization are kept; no folding, no normalization', async () => {
  const nfc = 'café';
  const nfd = 'café';
  const { session } = await open({
    [`${nfc}.md`]: page('cafe-nfc', 'NFC', `![x](img/${nfc}.png)`),
    [`${nfd}.md`]: page('cafe-nfd', 'NFD', `![x](img/${nfd}.png)`),
    [`img/${nfc}.png`]: PNG,
    'Guide.md': page('guide-upper', 'Upper'),
    'guide.md': page('guide-lower', 'Lower', '![i](Image.png) ![j](image.png)'),
    'Image.png': PNG,
  }, GH);
  const { handle, items } = await scanAll(session);
  assert.deepEqual(items.map((i) => i.nativeId).sort(), ['cafe-nfc', 'cafe-nfd', 'guide-lower', 'guide-upper']);
  const nfcPage = await readPage(session, handle, items.find((i) => i.nativeId === 'cafe-nfc'));
  assert.equal(nfcPage.document, `${nfc}.md`);
  const nfdPage = await readPage(session, handle, items.find((i) => i.nativeId === 'cafe-nfd'));
  assert.equal(nfdPage.document, `${nfd}.md`);
  assert.notEqual(nfcPage.document, nfdPage.document);
  assert.equal(codeOf(await readMedia(session, handle, 'cafe-nfc', `img/${nfc}.png`)), 'ready');
  assert.equal(codeOf(await readMedia(session, handle, 'cafe-nfd', `img/${nfd}.png`)), 'CONTENT_IMAGE_NOT_FOUND', 'the NFD name is not the stored NFC file');
  await readPage(session, handle, items.find((i) => i.nativeId === 'guide-lower'));
  assert.equal(codeOf(await readMedia(session, handle, 'guide-lower', 'Image.png')), 'ready');
  assert.equal(codeOf(await readMedia(session, handle, 'guide-lower', 'image.png')), 'CONTENT_IMAGE_NOT_FOUND');
});

test('unsafe file names (backslash, control characters) are reported as error items, never dropped or materialized', async () => {
  const { session } = await open({ 'a.md': page('a1', 'A'), 'back\\slash.md': page('bs', 'Backslash'), 'tab\there.md': page('tab', 'Tab') }, GH);
  const { handle, items } = await scanAll(session);
  assert.deepEqual(items.map((i) => i.nativeId).sort(), ['a1', 'file:back\\slash.md', 'file:tab\there.md']);
  for (const id of ['file:back\\slash.md', 'file:tab\there.md']) {
    const r = await readPage(session, handle, items.find((i) => i.nativeId === id), 'x');
    assert.equal(r.kind, 'error');
    assert.equal(r.diagnostic.code, 'SOURCE_UNSUPPORTED');
    assert.match(r.diagnostic.message, /not a safe path/);
  }
});
