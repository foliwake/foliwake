// R3 P5 (plan §4 P5): a consumer outside src/ that imports only the storage library's exports reads a
// site written by the frozen 9084a08 engine (the compat-9084a08 objects): the live chain and a page.
// Run on the memory store and on the filesystem store (P4).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import ts from 'typescript';

import { createMemoryStore } from '@foliwake/versioned-repository/store';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { PROJECT_ROOT } from '../integration/helpers.js';
import { loadObjects, readLiveSite } from '../fixtures/independent-consumer/read-live-site.mjs';

const CONSUMER = path.join(PROJECT_ROOT, 'test/fixtures/independent-consumer/read-live-site.mjs');
const FIXTURE = path.join(PROJECT_ROOT, 'test/fixtures/compat-9084a08-before-cas');
const objects = JSON.parse(await readFile(path.join(FIXTURE, 'objects.json'), 'utf8'));
const expected = JSON.parse(await readFile(path.join(FIXTURE, 'expected.json'), 'utf8'));
const { releases } = expected;
// The committed live chain at this point of the 9084a08 sequence, newest first.
const LIVE_CHAIN = [releases.codePromote, releases.rollback, releases.second, releases.first, releases.init];

const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-independent-'));
after(() => rmSync(base, { recursive: true, force: true }));

test('the consumer imports only @foliwake/versioned-repository subpaths and Node built-ins', async () => {
  const imports = ts.preProcessFile(await readFile(CONSUMER, 'utf8'), true, true).importedFiles.map((f) => f.fileName);
  assert.ok(imports.length > 0);
  assert.deepEqual(imports.filter((spec) => !spec.startsWith('@foliwake/versioned-repository/') && !spec.startsWith('node:')), []);
});

async function check(store) {
  await loadObjects(store, objects);
  const site = await readLiveSite(store, { pagePath: '/help' });
  assert.deepEqual(site.chain.map((r) => r.id), LIVE_CHAIN, 'the live chain the 9084a08 engine committed');
  assert.equal(site.generation, LIVE_CHAIN.length);
  assert.equal(site.chain[0].codeRelease, expected.codeRelease, 'the code-promotion release is live');
  assert.ok(site.chain.every((r) => /^cr_[0-9a-f]{64}$/.test(r.contentRelease)));
  // Pinned independently: the 9084a08 origin's own served response for /help (expected.json) embeds
  // exactly the body read here. /help is the page that differs between releases: the `second`
  // release changed it and the rollback restored it, so reading an older release would not pass.
  // Exact bytes, resolved from the raw fixture without the package: live ref → its site release →
  // its content release → the /help entry → that blob.
  const raw = (key) => Buffer.from(objects[key].base64, 'base64');
  const rec = (key) => JSON.parse(raw(key).toString('utf8'));
  const liveRelease = rec(`site-releases/${rec('refs/live.json').site_release}.json`);
  const helpBody = rec(`content-releases/${liveRelease.content_release}.json`).entries['/help'].body;
  assert.equal(site.page.html, raw(`blobs/sha256/${helpBody.slice('sha256:'.length)}`).toString('utf8'), 'exactly the current /help body');
  const served = expected.pages['/help'].body;
  assert.ok(served.includes(site.page.html), 'the body read is the one the 9084a08 origin served for /help');
  assert.match(served, new RegExp(`<title>${site.page.title}</title>`));
  const json = (key) => JSON.parse(Buffer.from(objects[key].base64, 'base64').toString('utf8'));
  const secondContent = json(`content-releases/${json(`site-releases/${releases.second}.json`).content_release}.json`);
  const secondHelp = Buffer.from(objects[`blobs/sha256/${secondContent.entries['/help'].body.slice('sha256:'.length)}`].base64, 'base64').toString('utf8');
  assert.notEqual(secondHelp, site.page.html, 'the superseded /help of the `second` release differs');
  assert.ok(!served.includes(secondHelp), 'and the served page does not contain it');
}

test('reads the 9084a08 site from the memory store', async () => {
  await check(createMemoryStore());
});

test('reads the 9084a08 site from the filesystem store', async () => {
  const store = createFilesystemStore({ root: path.join(base, 'store') });
  try {
    await check(store);
  } finally {
    store.close();
  }
});

test('an empty store has no live site', async () => {
  assert.deepEqual(await readLiveSite(createMemoryStore()), { chain: [], page: null });
});
