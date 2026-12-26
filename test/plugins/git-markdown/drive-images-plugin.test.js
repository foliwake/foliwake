// git-markdown with `driveImages`: text from the Git commit (the engine's test repository), images
// below `art/` from a Google Drive folder served by the fake Google of the Drive connector's tests
// through op.fetch (no network, no Google).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { validateGeneratedPage } from '../../../dist/sources/plugin-helpers.js';
import { DriveTree, makeDrive, makeServiceAccount } from '../google-drive-markdown/helpers.js';
import { PNG, dump, engineValidate, makeOp, makePng, open, page, readPage, scanAll } from './helpers.js';

const GH = { repository: 'https://github.com/acme/content', branch: 'main' };
const CAR = makePng(8, 8, (x, y) => [x * 30, y * 30, 200]);
const CAR_V2 = makePng(8, 8, (x, y) => [200, x * 30, y * 30]);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const SA = makeServiceAccount();
const CREDENTIALS = { serviceAccountKey: SA.json };
const NO_WAIT = { settle: { attempts: 2, delayMs: 0 } };
const UNSHARED = { ...GH, driveImages: { auth: 'service-account', folderId: 'notShared0000000000' } };

const TREE = {
  'lessons/overtaking.md': page('overtaking', 'Overtaking', '![Car](../art/ge/car.png)\n\n![Road](../images/road.png)'),
  'images/road.png': PNG,
};

/** A Drive art folder with ge/car.png, its fake Google, and the settings that point at it. */
function driveWith(files = { 'ge/car.png': CAR }) {
  const tree = new DriveTree(files);
  const drive = makeDrive(tree, SA);
  const settings = { ...GH, driveImages: { auth: 'service-account', folderId: tree.root } };
  return { tree, drive, settings };
}

async function openWithDrive(gitTree, { drive, settings }, extra = {}) {
  const secrets = [];
  const context = { registerSecret: (v) => secrets.push(v) };
  const opened = await open(gitTree, settings, { credentials: CREDENTIALS, context, ...extra });
  const op = () => makeOp({ fetch: drive.fetch });
  return { ...opened, op, secrets };
}

const readMediaOf = (session, handle, nativeId, media, op) =>
  session.readMedia({ scanId: handle.scanId, nativeId, handle: media }, op);

test('art/ from Drive: fingerprints, recorded versions, bytes with revision null; Git images unchanged', async () => {
  const fake = driveWith();
  const { session, op, secrets } = await openWithDrive(TREE, fake);
  const { handle, items } = await scanAll(session, { op: op(), listOp: op() });
  assert.equal(handle.consistency, 'immutable-revision');
  assert.match(items[0].fingerprint, /^gm-art1:[0-9a-f]{64}$/, 'a page of a source with driveImages has a fingerprint');
  const ready = await readPage(session, handle, items[0], 'overtaking', op());
  const byHandle = Object.fromEntries(ready.media.map((m) => [m.handle, m]));
  const carId = fake.tree.idOf('ge/car.png');
  assert.equal(byHandle['art/ge/car.png'].name, '../art/ge/car.png');
  assert.equal(byHandle['art/ge/car.png'].fingerprint, `drive-sha256:${sha256(CAR)}:${CAR.length}:${carId}`);
  assert.equal(byHandle['images/road.png'].fingerprint, undefined, 'a Git image has no media fingerprint');
  const [row] = JSON.parse(ready.observed.drive_art_1);
  assert.deepEqual(row.slice(0, 3), ['art/ge/car.png', carId, sha256(CAR)]);

  const rawCar = await readMediaOf(session, handle, 'overtaking', 'art/ge/car.png', op());
  const car = engineValidate.validateMediaResult(rawCar);
  assert.equal(car.ok, true);
  assert.equal(car.value.mediaType, 'image/png');
  assert.equal(car.value.revision, null, 'a Drive image is not part of the pinned commit');
  assert.ok(Buffer.from(car.value.bytes).equals(CAR));
  const road = await readMediaOf(session, handle, 'overtaking', 'images/road.png', op());
  assert.equal(road.revision, handle.revision, 'Git images keep the commit revision');

  const media = { 'art/ge/car.png': car.value.bytes, 'images/road.png': road.bytes };
  const diagnostics = await validateGeneratedPage(ready.markdown, ready.document, { media });
  assert.deepEqual(
    diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  // One folder check, one listing per level, one download.
  assert.equal(fake.drive.counts().download, 1);
  assert.equal(fake.drive.listings(), 2);
  // Every access token and every part of the JSON key are registered as runtime secrets.
  for (const token of fake.drive.tokens()) assert.ok(secrets.includes(token));
  assert.ok(secrets.includes(SA.key.private_key), 'the private key');
  assert.ok(secrets.includes(SA.key.private_key_id), 'its key ID');
  const bodyLine = SA.key.private_key.split('\n')[1];
  assert.ok(secrets.includes(bodyLine), 'a PEM body line');
});

test('the item fingerprint follows the Drive image: same listing, same value; new bytes, a new value', async () => {
  const fake = driveWith();
  const first = await openWithDrive(TREE, fake);
  const a = (await scanAll(first.session, { op: first.op(), listOp: first.op() })).items[0].fingerprint;
  const second = await openWithDrive(TREE, fake);
  const b = (await scanAll(second.session, { op: second.op(), listOp: second.op() })).items[0].fingerprint;
  assert.equal(a, b);
  fake.tree.set('ge/car.png', CAR_V2);
  const third = await openWithDrive(TREE, fake);
  const c = (await scanAll(third.session, { op: third.op(), listOp: third.op() })).items[0].fingerprint;
  assert.notEqual(c, a);
  assert.equal(fake.drive.counts().download, 0, 'the listing alone gives the fingerprints');
});

test('a change of md5Checksum alone changes the item fingerprint (the recorded versions name it)', async () => {
  const fake = driveWith();
  const first = await openWithDrive(TREE, fake);
  const a = (await scanAll(first.session, { op: first.op(), listOp: first.op() })).items[0].fingerprint;
  fake.tree.files[fake.tree.idOf('ge/car.png')].md5 = null;
  const second = await openWithDrive(TREE, fake);
  const b = (await scanAll(second.session, { op: second.op(), listOp: second.op() })).items[0].fingerprint;
  assert.notEqual(b, a);
});

test('an image without sha256Checksum: no fingerprint for the page or the image (read every sync)', async () => {
  const fake = driveWith();
  fake.tree.files[fake.tree.idOf('ge/car.png')].sha256 = null;
  const { session, op } = await openWithDrive(TREE, fake);
  const { handle, items } = await scanAll(session, { op: op(), listOp: op() });
  assert.equal(items[0].fingerprint, null);
  const ready = await readPage(session, handle, items[0], 'overtaking', op());
  assert.equal(ready.media.find((m) => m.handle === 'art/ge/car.png').fingerprint, undefined);
  const car = await readMediaOf(session, handle, 'overtaking', 'art/ge/car.png', op());
  assert.equal(car.kind, 'ready', 'verified by MD5');
});

test('an image missing in Drive is CONTENT_IMAGE_NOT_FOUND at the page line (the sync is rejected)', async () => {
  const fake = driveWith();
  const tree = { 'index.md': page('home', 'Home', 'Intro\n\n![Sign](art/ge/sign.png)') };
  const { session, op } = await openWithDrive(tree, fake);
  const { handle, items } = await scanAll(session, { op: op(), listOp: op() });
  assert.equal(items[0].fingerprint, null);
  const ready = await readPage(session, handle, items[0], 'home', op());
  assert.equal(ready.media[0].fingerprint, undefined);
  const result = await readMediaOf(session, handle, 'home', 'art/ge/sign.png', op());
  assert.equal(result.kind, 'error');
  assert.equal(result.diagnostic.code, 'CONTENT_IMAGE_NOT_FOUND');
  assert.equal(result.diagnostic.severity, 'error');
  assert.deepEqual(result.diagnostic.origin, { kind: 'file', file: 'index.md', line: 11, column: 1 });
});

test('an image still being saved: downloaded again, then a retryable SOURCE_CHANGED', async () => {
  const fake = driveWith();
  // The listing names the old checksum; the bytes served are newer.
  const id = fake.tree.idOf('ge/car.png');
  fake.tree.files[id] = { ...fake.tree.files[id], sha256: sha256(CAR_V2), md5: undefined };
  const { session, op } = await openWithDrive(TREE, fake, { pluginOptions: NO_WAIT });
  const { handle, items } = await scanAll(session, { op: op(), listOp: op() });
  await readPage(session, handle, items[0], 'overtaking', op());
  const result = await readMediaOf(session, handle, 'overtaking', 'art/ge/car.png', op());
  assert.equal(result.diagnostic.code, 'SOURCE_CHANGED');
  assert.equal(result.retryable, true);
  assert.equal(fake.drive.counts().download, NO_WAIT.settle.attempts);
});

test('checkConnection checks the Drive art folder too', async () => {
  const fake = driveWith();
  const good = await openWithDrive(TREE, fake);
  const ok = await good.session.checkConnection(good.op());
  assert.equal(ok.ok, true, JSON.stringify(ok.diagnostics));
  const missing = { ...fake, settings: UNSHARED };
  const bad = await openWithDrive(TREE, missing);
  const result = await bad.session.checkConnection(bad.op());
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, 'SOURCE_UNAVAILABLE');
  assert.match(result.diagnostics[0].message, /^Drive art folder: /);
  assert.match(result.diagnostics[0].fix, /share the folder/i);
  assert.equal(result.revision, ok.revision, 'the repository part still answered');
});

test('files committed below art/ are ignored with a warning; a page using one gets a page warning', async () => {
  const fake = driveWith();
  const tree = { ...TREE, 'art/ge/car.png': PNG, 'art/old.png': PNG };
  const { session, op, log } = await openWithDrive(tree, fake);
  const scanOp = op();
  const { handle, items } = await scanAll(session, { op: scanOp, listOp: op() });
  assert.ok(
    scanOp.logger.lines.some((l) => /2 file\(s\) committed below art\/ are ignored/.test(l)),
    dump(log.lines),
  );
  const ready = await readPage(session, handle, items[0], 'overtaking', op());
  assert.deepEqual(
    ready.diagnostics.map((d) => [d.code, d.severity]),
    [['CONTENT_IMAGE_IGNORED', 'warning']],
  );
  const car = await readMediaOf(session, handle, 'overtaking', 'art/ge/car.png', op());
  assert.ok(Buffer.from(car.bytes).equals(CAR), 'the Drive bytes, not the committed file');
});

test('a folder that is not shared fails the scan with the Drive code', async () => {
  const fake = driveWith();
  const missing = { ...fake, settings: UNSHARED };
  const { session, op } = await openWithDrive(TREE, missing);
  await assert.rejects(session.beginScan({ kind: 'all' }, op()), (error) => {
    assert.equal(error.code, 'SOURCE_UNAVAILABLE');
    assert.match(error.message, /Drive art folder/);
    return true;
  });
});

test('settings: driveImages is validated; a source without it never loads Google code or calls op.fetch', async () => {
  const { createPlugin } = await import('./helpers.js');
  const plugin = createPlugin();
  const settings = { ...GH, driveImages: { auth: 'password', folderId: 'x', prefix: '.art', extra: 1 } };
  const bad = plugin.validateConfig(settings);
  assert.equal(bad.ok, false);
  const fields = bad.diagnostics.map((d) => d.field).sort();
  assert.deepEqual(fields, ['driveImages.auth', 'driveImages.extra', 'driveImages.folderId', 'driveImages.prefix']);
  const plain = await open(TREE, GH);
  const scanOp = makeOp();
  const { items } = await scanAll(plain.session, { op: scanOp });
  assert.deepEqual(scanOp.fetchCalls, []);
  assert.equal(items[0].fingerprint, undefined, 'a plain Git source lists no fingerprints (unchanged behaviour)');
});

test('with driveImages, a relative path into _art/ (the folder of art keys) is refused at the page', async () => {
  const fake = driveWith();
  const tree = { 'index.md': page('home', 'Home', '![Car](_art/default/car.png)'), '_art/default/car.png': PNG };
  const { session, op } = await openWithDrive(tree, fake);
  const { handle, items } = await scanAll(session, { op: op(), listOp: op() });
  const request = { scanId: handle.scanId, nativeId: 'home', pageId: 'home', expectedRevision: null };
  const raw = await session.readPage(request, op());
  assert.equal(raw.kind, 'error');
  assert.equal(raw.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.match(raw.diagnostic.message, /_art\/, the folder of art keys/);
  assert.equal(items.length, 1);
});
