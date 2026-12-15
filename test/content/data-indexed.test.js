// Indexed files a page links (`[Games](./data/games.fwix)`): on a site that names the kind the link carries its type
// and `data-file="indexed"`; elsewhere it is no data link. The provider every local path shares (`page check`,
// `foliwake dev`, a sync's render, preview and publish) reads every block: a good head with a broken tail is a page
// error, also for a local copy beside a pointer. A pointer to a file over the bound of the whole check is refused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { before, test } from 'node:test';

import { pointerBytes } from '../../dist/files/pointer.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { FWIX_TYPE, INDEXED_DATA, indexedFile, withBrokenTail } from '../files/indexed-helpers.js';
import { buildPage, errors, pageText } from './data-helpers.js';

const T = { timeout: 60_000 };
const MB = 1024 * 1024;
const PAGE = pageText('[Games](./data/games.fwix)');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pointerOf = (bytes) => pointerBytes({ sha256: sha(bytes), bytes: bytes.length, type: FWIX_TYPE });
const build = (files, data = INDEXED_DATA) => buildPage({ 'p.md': PAGE, ...files }, { data });
const codesOf = (page) => errors(page).map((problem) => problem.code);

let good;
let broken;
before(async () => {
  good = await indexedFile();
  broken = withBrokenTail(good);
});

test('a linked file is listed with its kind, type and size, and marked in the HTML', T, async () => {
  const page = await build({ 'data/games.fwix': good });
  assert.deepEqual(codesOf(page), []);
  const { kind, type, bytes } = page.data['data/games.fwix'];
  assert.deepEqual({ kind, type, bytes }, { kind: 'indexed', type: FWIX_TYPE, bytes: good.length });
  assert.match(page.body, /<a href="[^"]+games\.fwix" type="application\/vnd\.foliwake\.fwix" data-file="indexed">/);
});

test('a site that does not name the kind has no such data link', T, async () => {
  const page = await build({ 'data/games.fwix': good }, resolveDataSettings({ files: {} }));
  assert.equal(page.data, undefined);
  assert.doesNotMatch(page.body, /data-file/);
});

test('a good head with a broken tail is a page error', T, async () => {
  const page = await build({ 'data/games.fwix': broken });
  assert.deepEqual(codesOf(page), ['CONTENT_DATA_INVALID']);
});

test('a local copy beside its pointer is checked whole too', T, async () => {
  const pointed = (bytes) => build({ 'data/games.fwix': bytes, 'data/games.fwix.ptr': pointerOf(bytes) });
  assert.deepEqual(codesOf(await pointed(good)), []);
  assert.deepEqual(codesOf(await pointed(broken)), ['CONTENT_DATA_INVALID']);
});

test('a pointer to a file over the bound of the whole check is refused at any limit', T, async () => {
  const raised = resolveDataSettings({ files: { allow: ['indexed'], limits: { indexed: { maxBytes: 2048 * MB } } } });
  const pointer = pointerBytes({ sha256: 'a'.repeat(64), bytes: 64 * MB + 1, type: FWIX_TYPE });
  const page = await build({ 'data/games.fwix.ptr': pointer }, raised);
  assert.deepEqual(codesOf(page), ['CONTENT_DATA_TOO_LARGE']);
  assert.match(errors(page)[0].message, /check of the whole file/);
});
