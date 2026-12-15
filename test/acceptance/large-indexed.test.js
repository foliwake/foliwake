// The whole way of a real indexed file of gigabytes over SeaweedFS, with the engine's own part size, thresholds and
// limits. Opt-in, never in CI:
//
//   FOLIWAKE_LARGE_FWIX=/data/openings.fwix nice node --test test/acceptance/large-indexed.test.js
//
// An upload cut by a killed server and resumed on another one, the whole check, the pointer, a preview, a publish, a
// lookup in the last block through the origin, a second version, and a rollback with no server running. The file is
// only read. It prints the times and the peak memory, and removes everything it stored. It needs the size of the file
// twice on the disk of the store, at the most, and refuses to start when less than 20 GB would stay free.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { copyFile, mkdir, stat, statfs, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { startOrigin, storeAssetStreams } from '@foliwake/origin/server';

import { addAsset } from '../../dist/files/local/assets.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { uploadFile } from '../../dist/files/upload/client.js';
import { fileDigest } from '../../dist/shared/file-digest.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { FWIX_TYPE, indexedFileOfSize } from '../files/indexed-helpers.js';
import { lastRecordOf, lookedUp } from '../files/large-lookup.js';
import { startServer, stopped } from '../files/upload-process.js';
import { cleanupAll, live, setup } from '../publish/helpers.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';

const FILE = process.env.FOLIWAKE_LARGE_FWIX;
const GB = 1024 ** 3;
const MiB = 1024 * 1024;
const FREE_AFTER = 20 * GB;
const KILL_AFTER_PART = 40;
const PAGE = '---\nid: games\npath: /games\ntitle: Games\n---\n\n# Games\n\n[All games](./data/games.fwix)\n';
const DATA = resolveDataSettings({ files: { allow: ['indexed'], limits: { indexed: { maxBytes: 2 * GB } } } });
const codes = (result) => (result.diagnostics ?? []).map((diagnostic) => diagnostic.code);

async function requireSpace(size) {
  const { bavail, bsize } = await statfs(os.tmpdir());
  const left = bavail * bsize - 2 * size;
  assert.ok(left > FREE_AFTER, `only ${Math.round(left / GB)} GB would stay free`);
}

/** Times of the steps, in seconds, and what else the run found. */
function notes() {
  const found = {};
  const timed = async (name, work) => {
    const from = performance.now();
    const result = await work();
    found[name] = Math.round((performance.now() - from) / 100) / 10;
    console.log(`${name}: ${found[name]} s`);
    return result;
  };
  return { found, timed };
}

/** Server processes over one bucket, with one set of accounts. */
function serversOver(bucket, dir) {
  const started = [];
  let key;
  return {
    async start() {
      const own = { authDir: path.join(dir, 'auth'), scratchDir: path.join(dir, 'scratch') };
      for (const each of Object.values(own)) await mkdir(each, { recursive: true });
      const server = await startServer({ mode: 's3', s3: bucket.config, timeoutMs: 10_000, ...own, key });
      key ??= server.key;
      started.push(server);
      await server.reset();
      return server;
    },
    clientOf: (server, extra = {}) => ({ origin: server.base, site: 'acme', token: key, ...extra }),
    async kill(server) {
      server.child.kill('SIGKILL');
      await stopped(server.child);
    },
    async killAll() {
      for (const { child } of started) child.kill('SIGKILL');
      await Promise.all(started.map(({ child }) => stopped(child)));
    },
  };
}

async function filesRequest(client, route, init = {}) {
  const headers = { authorization: `Bearer ${client.token}`, ...init.headers };
  const answer = await fetch(`${client.origin}/api/sites/acme/files/${route}`, { ...init, headers });
  return { status: answer.status, body: await answer.json() };
}

/** What the other processes and a preview say while the check runs. */
async function whileChecked({ checking, other, file, publisher }) {
  const body = JSON.stringify({ operation: 'check', objects: [file] });
  const batch = { method: 'POST', headers: { 'content-type': 'application/json' }, body };
  const [here, elsewhere] = [await filesRequest(checking, 'batch', batch), await filesRequest(other, 'batch', batch)];
  assert.equal(here.body.objects[0].status, 'verifying');
  assert.equal(elsewhere.body.objects[0].status, 'unverified');
  const download = await filesRequest(checking, `${file.sha256}.fwix`);
  assert.deepEqual([download.status, download.body.error.code], [409, 'FILE_NOT_VERIFIED']);
  const refused = await publisher.publish({ pages: ['games'], requestedBy: 'test' });
  assert.ok(codes(refused).includes('FILE_NOT_VERIFIED'), JSON.stringify(refused).slice(0, 500));
}

/** The site, the file and what the stages below share. */
async function prepare({ bucket, dir, servers, closing }) {
  const { found, timed } = notes();
  const { size } = await stat(FILE);
  const { sha256 } = await timed('hash the file', () => fileDigest(FILE));
  const store = bucket.makeStore({ timeoutMs: 10_000 });
  const { ws, publisher } = await setup({ store, data: DATA });
  closing.push(async () => publisher.close());
  await mkdir(path.join(ws, 'content', 'data'), { recursive: true });
  await writeFile(path.join(ws, 'content', 'games.md'), PAGE);
  const pointer = path.join(ws, 'content', 'data', 'games.fwix.ptr');
  const declared = { sha256, bytes: size, ext: 'fwix' };
  await writeFile(pointer, pointerBytes({ ...declared, type: FWIX_TYPE }));
  return { found, timed, dir, servers, closing, store, publisher, pointer, declared };
}

/** A publish of the page, and the files its live entry names. */
async function published({ publisher, store }) {
  const result = await publisher.publish({ pages: ['games'], requestedBy: 'test' });
  assert.equal(result.state, 'committed', JSON.stringify(result).slice(0, 500));
  return (await live(store)).cr.entries['/games'].media;
}

/** An upload whose server is killed on the way. */
async function cutUpload({ servers, timed, declared }) {
  const server = await servers.start();
  const onPart = (n) => n === KILL_AFTER_PART && servers.kill(server);
  const cut = uploadFile(servers.clientOf(server, { onPart, pollMs: 500 }), { path: FILE, ...declared });
  await timed(`upload ${KILL_AFTER_PART} parts`, () => assert.rejects(cut));
}

/** The observations made while the check ran; without them the run proves nothing about that time. */
function requireObserved(observed) {
  assert.ok(observed instanceof Promise, 'nobody asked while the check ran');
  return observed;
}

/** `asset add` on another server: the rest of the parts, and the whole check with everybody asking meanwhile. */
async function resumedAdd(run, local, { checking, other }) {
  const { servers, found, declared, publisher, pointer } = run;
  const at = { begun: performance.now() };
  let observed;
  const onStage = (stage) => {
    at[stage] = performance.now();
    console.log(`stage: ${stage}`);
    if (stage !== 'checking') return;
    const clients = { checking: servers.clientOf(checking), other: servers.clientOf(other) };
    observed = whileChecked({ ...clients, file: declared, publisher }).catch((error) => error);
  };
  const onPart = (n) => {
    found['resumed at part'] ??= n;
  };
  const added = await addAsset(servers.clientOf(checking, { onStage, onPart }), local);
  const ended = performance.now();
  const seen = Object.keys(at);
  assert.deepEqual(seen, ['begun', 'hashing', 'checking-here', 'uploading', 'checking'], 'every stage was seen');
  assert.equal(await requireObserved(observed), undefined);
  const seconds = (from, to) => Math.round((to - from) / 1000);
  found['hash, then check on this computer'] = seconds(at.begun, at.uploading);
  found['upload of the rest'] = seconds(at.uploading, at.checking);
  found['whole check on the server'] = seconds(at.checking, ended);
  assert.equal(found['resumed at part'], KILL_AFTER_PART + 1);
  assert.equal(added.sent, declared.bytes - KILL_AFTER_PART * 16 * MiB);
  found['server memory growth, MB'] = await checking.report();
  await copyFile(added.pointer, pointer);
}

/** The same command again: the server has the file, so it is hashed and nothing else. */
async function addedAgain({ servers, timed }, local, server) {
  const stages = [];
  const client = servers.clientOf(server, { onStage: (stage) => stages.push(stage) });
  assert.equal((await timed('asset add again', () => addAsset(client, local))).sent, 0);
  assert.deepEqual(stages, ['hashing']);
}

/** The preview, the release and a lookup in the last block; how to go back to that release and look it up again. */
async function firstVersion(run) {
  const { timed, found, publisher, store, closing, declared } = run;
  assert.equal((await timed('preview', () => publisher.preview({ pages: ['games'] }))).state, 'done');
  await timed('publish', () => published(run));
  const release = (await live(store)).ref.site_release;
  const options = { store, site: 'test', channel: 'live', port: 0, assetStreams: storeAssetStreams(store), log() {} };
  const origin = await startOrigin(options);
  closing.push(() => new Promise((resolve) => origin.close(resolve)));
  const expected = await lastRecordOf(FILE, declared.bytes);
  const address = `http://127.0.0.1:${origin.address().port}/media/${declared.sha256}.fwix`;
  const lookup = () => lookedUp(address, declared.bytes, expected);
  found['lookup in the last block'] = await timed('lookup', lookup);
  return { release, lookup };
}

async function secondVersion(run, server) {
  const { timed, dir, servers, pointer } = run;
  const next = path.join(dir, 'next.fwix');
  await writeFile(next, indexedFileOfSize(70 * MiB));
  const added = await timed('second version, 70 MiB, added', () => addAsset(servers.clientOf(server), next));
  await copyFile(added.pointer, pointer);
  const media = await timed('second version published', () => published(run));
  assert.ok(media.includes(`media/${added.sha256}.fwix`));
}

/** Back to the first version with no server running: a rollback uploads and checks nothing. */
async function rolledBack({ servers, timed, publisher, store, declared }, { release, lookup }) {
  await servers.killAll();
  const back = await timed('rollback', () => publisher.rollback({ to: release, requestedBy: 'test' }));
  assert.equal(back.state, 'committed');
  assert.ok((await live(store)).cr.entries['/games'].media.includes(`media/${declared.sha256}.fwix`));
  await timed('lookup after the rollback', lookup);
}

async function wholeWay(made) {
  const run = await prepare(made);
  await cutUpload(run);
  const [checking, other] = [await run.servers.start(), await run.servers.start()];
  const local = path.join(run.dir, 'games.fwix');
  await symlink(FILE, local);
  await resumedAdd(run, local, { checking, other });
  await addedAgain(run, local, other);
  const first = await firstVersion(run);
  await secondVersion(run, other);
  await rolledBack(run, first);
  const peak = Math.round(process.resourceUsage().maxRSS / 1024);
  run.found['peak memory of the command, the publisher and the origin in one process, MB'] = peak;
  return run.found;
}

test('a real file of gigabytes, from asset add to a rollback', { skip: !FILE, timeout: 75 * 60_000 }, async () => {
  const env = await s3Environment();
  assert.equal(env.unreachable, null);
  await requireSpace((await stat(FILE)).size);
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-large-e2e-')));
  const bucket = await createTestBucket(env);
  const servers = serversOver(bucket, dir);
  const closing = [];
  try {
    console.log(JSON.stringify(await wholeWay({ bucket, dir, servers, closing }), null, 2));
  } finally {
    await servers.killAll();
    for (const close of closing.reverse()) await close();
    await bucket.cleanup();
    await cleanupAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
