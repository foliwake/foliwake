// `foliwake dev` with the drafts folder of the project's choice (docs/contracts/media-catalog.md §6.3): the pages, the
// list in the corner, the watcher and the terminal go by `draftPicturesDir`, and pictures at the usual place are told.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';

import { draftsFolderOf } from '../../dist/catalog/index.js';
import { startDev } from '../../dist/cli/process/dev.js';
import { startDevServer } from '../../dist/server/server.js';
import { page } from '../catalog/asset-site.js';
import { DRAFTS, linkTo, png, sha256, write } from '../catalog/draft-site.js';

const T = { timeout: 60_000 };
const SHOWN = `../lessons/${DRAFTS}/signs/arm.png`;

let root;
let folder;
let code;
let mine;
let other;
let stop;
let cacheBefore;
before(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-dev-folder-')));
  [mine, other] = [await png(60, 1), await png(60, 2)];
  cacheBefore = process.env.FOLIWAKE_CACHE_DIR;
  process.env.FOLIWAKE_CACHE_DIR = path.join(root, 'cache');
});
after(async () => {
  if (cacheBefore === undefined) delete process.env.FOLIWAKE_CACHE_DIR;
  else process.env.FOLIWAKE_CACHE_DIR = cacheBefore;
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  folder = await mkdtemp(path.join(root, 'project-'));
  code = path.join(folder, 'code');
  await mkdir(code);
  await write(folder, 'lessons/a.md', page('a', '![An arm](asset:signs/arm)'));
});
afterEach(async () => {
  await stop?.();
  stop = null;
});

const pageAt = async (origin) => (await fetch(`${origin}/a`)).text();

/** The real command, its lines and its address. */
async function dev(more) {
  const sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../lessons' } }];
  const site = { id: 'docs', code: { root: '.' }, sources, ...more };
  const config = await write(code, 'foliwake.config.json', JSON.stringify({ version: 1, sites: [site] }));
  const [lines, warnings] = [[], []];
  const started = (stopping) => (stop = stopping);
  await startDev(
    { config, port: 0 },
    (line) => lines.push(line),
    (line) => warnings.push(line),
    started,
  );
  const [origin] = /http:\/\/127\.0\.0\.1:\d+/.exec(lines.join('\n'));
  return { origin, warnings, told: lines.filter((line) => line.startsWith('Draft pictures')) };
}

test('the command shows the drafts beside the content, and names what is left at the usual place', T, async () => {
  await write(folder, `lessons/${DRAFTS}/signs/arm.png`, mine);
  await write(code, `${DRAFTS}/signs/arm.png`, other);
  const { origin, told, warnings } = await dev({ draftPicturesDir: `../lessons/${DRAFTS}` });
  assert.equal(told.length, 1);
  assert.ok(told[0].startsWith(`Draft pictures: ${path.join(folder, 'lessons', DRAFTS)}  (`), told[0]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^1 draft picture\(s\) left in .*code\/\.foliwake\/drafts: not shown/);
  const html = await pageAt(origin);
  assert.ok(html.includes(sha256(mine)) && !html.includes(sha256(other)));
  assert.ok(html.includes(`<code>${SHOWN}</code>`), 'the list in the corner names the file');
});

test('without the setting the command is as before', T, async () => {
  assert.deepEqual((await dev({})).told, []);
  await stop();
  await write(code, `${DRAFTS}/signs/arm.png`, mine);
  const { origin, told, warnings } = await dev({});
  const what = 'signs/arm.png there is shown for asset:signs/arm, here only';
  const line = `Draft pictures: ${path.join(code, DRAFTS)}  (${what})`;
  assert.deepEqual([told, warnings], [[line], []]);
  assert.ok((await pageAt(origin)).includes(sha256(mine)));
});

test('a new draft in the folder reaches a kept site and reloads an open page', T, async () => {
  const drafts = draftsFolderOf({ codeRoot: code, draftPicturesDir: path.join(folder, 'lessons', DRAFTS) });
  const watching = { port: 0, watch: true, rescanIntervalMs: 100, liveReload: { debounceMs: 50, polling: true } };
  const options = { contentRoot: path.join(folder, 'lessons'), assetSource: linkTo({}), log: () => {}, drafts };
  const server = await startDevServer({ cwd: code, ...options, ...watching });
  stop = () => new Promise((resolve) => server.close(resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.ok(!(await pageAt(origin)).includes(sha256(mine)));
  const reload = new Promise((resolve) => server.reload.onReload(resolve));
  await write(folder, `lessons/${DRAFTS}/signs/arm.png`, mine);
  assert.ok((await pageAt(origin)).includes(sha256(mine)));
  assert.deepEqual((await reload).files, [SHOWN]);
});
