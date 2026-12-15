// Indexed files a page links (`[Games](./data/games.fwix)`): on a site that names the kind the link carries its type
// and `data-file="indexed"`; elsewhere it is no data link. The provider every local path shares (`page check`,
// `foliwake dev`, a sync's render, preview and publish) reads every block: a good head with a broken tail is a page
// error, also for a local copy beside a pointer. A pointer to a file over the bound of the whole check is refused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { memorySource } from '../../dist/files/byte-source.js';
import { checkIndexedFile } from '../../dist/files/indexed.js';
import { fileKindById } from '../../dist/files/kinds.js';
import { resolvePointed } from '../../dist/files/pointed.js';
import { createLocalDataProvider } from '../../dist/files/provider.js';
import { storedState } from '../../dist/files/upload/stored.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import {
  FWIX_TYPE,
  INDEXED_DATA,
  indexedFile,
  indexedFileOfSize,
  withBrokenHead,
  withBrokenTail,
} from '../files/indexed-helpers.js';
import { buildPage, errors, pageText, siteWith } from './data-helpers.js';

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
  const marks = 'type="application/vnd.foliwake.fwix" data-file="indexed" data-file-name="games.fwix"';
  assert.ok(page.body.includes(`<a href="/media/data/games.fwix" ${marks}>Games</a>`), page.body);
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

test('a pointer to a large file is accepted up to the limit of the site; the file itself never is', T, async () => {
  const raised = resolveDataSettings({ files: { allow: ['indexed'], limits: { indexed: { maxBytes: 2048 * MB } } } });
  const pointer = pointerBytes({ sha256: 'a'.repeat(64), bytes: 64 * MB + 1, type: FWIX_TYPE });
  const page = await build({ 'data/games.fwix.ptr': pointer }, raised);
  assert.deepEqual(codesOf(page), []);
  const over = pointerBytes({ sha256: 'a'.repeat(64), bytes: 2048 * MB + 1, type: FWIX_TYPE });
  assert.deepEqual(codesOf(await build({ 'data/games.fwix.ptr': over }, raised)), ['CONTENT_DATA_TOO_LARGE']);
  const plain = await build({ 'data/games.fwix': indexedFileOfSize(64 * MB + 1) }, raised);
  assert.deepEqual(codesOf(plain), ['CONTENT_DATA_TOO_LARGE']);
  assert.match(errors(plain)[0].message, /linked only through a pointer/);
  assert.match(errors(plain)[0].fix, /foliwake asset add/);
});

test('a large local copy beside its pointer: its SHA-256 and its head count, not its whole check', T, async () => {
  const raised = resolveDataSettings({ files: { allow: ['indexed'], limits: { indexed: { maxBytes: 2048 * MB } } } });
  const whole = indexedFileOfSize(64 * MB + 1);
  const pointed = (bytes, pointer = bytes) =>
    build({ 'data/games.fwix': bytes, 'data/games.fwix.ptr': pointerOf(pointer) }, raised);
  for (const bytes of [whole, withBrokenTail(whole)]) {
    const page = await pointed(bytes);
    assert.deepEqual(codesOf(page), []);
    const said = page.diagnostics.filter(({ severity }) => severity === 'warning');
    assert.deepEqual(
      said.map(({ code }) => code),
      ['CONTENT_DATA_PARTLY_CHECKED'],
    );
    assert.match(said[0].fix, /foliwake index verify .*data\/games\.fwix/);
  }
  assert.deepEqual(codesOf(await pointed(withBrokenHead(whole))), ['CONTENT_DATA_INVALID']);
  assert.deepEqual(codesOf(await pointed(withBrokenTail(whole), whole)), ['CONTENT_POINTER_MISMATCH']);
});

test('a pointer to a stored object that unpacks too far keeps the size code and its advice', T, async () => {
  const bomb = await indexedFile({ records: 8, payload: new Uint8Array(MB - 100) });
  const store = createMemoryStore();
  await store.putCreateOnly(`media/${sha(bomb)}.fwix`, bomb, FWIX_TYPE);
  // The real check with a bound of 3 MB: one of 1 GB would take minutes to reach.
  const pool = { check: ({ label }) => checkIndexedFile(memorySource(bomb), label, 3 * MB) };
  const dir = await siteWith({ 'data/games.fwix.ptr': pointerOf(bomb) });
  try {
    const contentRoot = path.join(dir, 'content');
    const kind = fileKindById('indexed');
    const blobs = { find: (file) => storedState(store, file, false, { pool }) };
    const named = { relativePath: 'data/games.fwix', label: '"games.fwix"', kind, format: kind.formats[0] };
    const pointerFile = { realPath: path.join(contentRoot, 'data', 'games.fwix.ptr'), size: 200 };
    const found = await resolvePointed({ contentRoot, settings: INDEXED_DATA, ...named, blobs, run: {} }, pointerFile);
    assert.equal(found.code, 'CONTENT_DATA_TOO_LARGE');
    assert.match(found.message, /unpacks to more than/);
    assert.match(found.fix, /Split the data into several files/);
    assert.equal((await store.head(`file-facts/v1/${sha(bomb)}.json`)).status, 'missing');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an aborted provider stops at the check of a file', T, async () => {
  const dir = await siteWith({ 'data/games.fwix': good });
  try {
    const cancelled = new Error('cancelled');
    const options = { contentRoot: path.join(dir, 'content'), settings: INDEXED_DATA };
    const provider = createLocalDataProvider({ ...options, signal: AbortSignal.abort(cancelled) });
    await assert.rejects(provider.describe('data/games.fwix'), cancelled);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
