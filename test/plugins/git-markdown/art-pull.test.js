// `foliwake art pull` (src/sources/art-pull.ts + plugins/git-markdown/lib/art-tree.js): a local copy
// of the Drive art folder, through the engine's approved fetch to the fake Google over loopback HTTPS
// and the credential resolver. No network, no Google, nothing written to Drive.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { credentialProviderFor } from '../../../dist/credentials/provider.js';
import { ArtPullError, MANIFEST_FILE, pullArt } from '../../../dist/sources/art-pull.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import {
  DOC_MIME,
  DriveTree,
  FOLDER_MIME,
  SHORTCUT_MIME,
  makeDrive,
  makeServiceAccount,
} from '../google-drive-markdown/helpers.js';
import { PNG, dump, installed, makePng, removeDir, tempDir } from './helpers.js';

const SA = makeServiceAccount();
const CAR = makePng(8, 8, (x, y) => [x * 30, y * 30, 200]);
const CAR_V2 = makePng(8, 8, (x, y) => [200, x * 30, y * 30]);
const SIGN = makePng(6, 6, (x, y) => [x * 40, 90, y * 40]);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const exists = (file) =>
  readFile(file).then(
    () => true,
    () => false,
  );

describe('foliwake art pull', () => {
  let registry;
  let server;
  let restore;
  let tree;
  let drive;
  const dirs = [];

  before(async () => {
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
    tree = new DriveTree({ 'ge/car.png': CAR, 'ge/signs/stop.png': SIGN, 'notes.txt': 'not an image' });
    tree.add('ge/dup.png', PNG);
    tree.add('ge/dup.png', PNG);
    tree.add('.hidden.png', PNG);
    tree.add('ge/lesson', { mimeType: DOC_MIME });
    tree.add('ge/link.png', { mimeType: SHORTCUT_MIME });
    drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
  });
  after(async () => {
    restore?.();
    await server?.close();
    await Promise.all(dirs.map(removeDir));
  });

  async function setup(settings = { auth: 'service-account', folderId: tree.root }) {
    const dir = await tempDir('art-pull');
    dirs.push(dir);
    const git = { repository: 'https://github.com/acme/lessons', branch: 'main', subfolder: 'lessons' };
    const credentials = { serviceAccountKey: 'DRIVE_SA_KEY' };
    const lessons = {
      id: 'lessons',
      plugin: 'git-markdown',
      owns: ['/lessons'],
      settings: { ...git, driveImages: settings },
      credentials,
    };
    const site = makeSite({ dir, registry, sources: [lessons] });
    const target = path.join(dir, 'work', 'lessons', 'art');
    return { dir, site, target };
  }

  // The pages folder is the target's parent: the art keys go to its `_art/`, never into this repository.
  const pull = (site, target, extra = {}) =>
    pullArt(site, 'lessons', {
      root: path.dirname(target),
      registry,
      credentials: credentialProviderFor({ DRIVE_SA_KEY: SA.json }, { dir: null }),
      to: target,
      ...extra,
      network: loopbackNetwork,
      settle: { attempts: 2, delayMs: 0 },
    });

  test('copies every image, skips what a sync would refuse, and a second run downloads nothing', async () => {
    const { site, target } = await setup();
    const first = await pull(site, target);
    assert.deepEqual(first.downloaded.sort(), ['ge/car.png', 'ge/signs/stop.png']);
    assert.ok((await readFile(path.join(target, 'ge/car.png'))).equals(CAR));
    assert.ok((await readFile(path.join(target, 'ge/signs/stop.png'))).equals(SIGN));
    const skipped = Object.fromEntries(first.skipped.map((s) => [s.path, s.reason]));
    const refused = ['.hidden.png', 'ge/dup.png', 'ge/lesson', 'ge/link.png', 'notes.txt'];
    assert.deepEqual(Object.keys(skipped).sort(), refused);
    assert.match(skipped['ge/dup.png'], /two or more/);
    const manifest = JSON.parse(await readFile(path.join(target, MANIFEST_FILE), 'utf8'));
    assert.equal(manifest.files['ge/car.png'].sha256, sha256(CAR));
    assert.ok(!dump(first).includes(SA.key.private_key.split('\n')[1]), 'no key material in the report');

    const before = drive.counts().download;
    const second = await pull(site, target);
    assert.equal(drive.counts().download - before, 0, 'an unchanged folder downloads nothing');
    assert.deepEqual([second.downloaded, second.unchanged], [[], 2]);
  });

  test('a changed image is downloaded again; a local edit is kept; a file gone from Drive is removed', async () => {
    const { dir, site, target } = await setup();
    await pull(site, target);
    const outside = path.join(dir, 'work', 'keep.png');
    await writeFile(outside, PNG);
    await writeFile(path.join(target, 'mine.png'), PNG);
    tree.set('ge/car.png', CAR_V2);
    await writeFile(path.join(target, 'ge/signs/stop.png'), PNG);
    const before = drive.counts().download;
    const report = await pull(site, target);
    assert.deepEqual(report.downloaded, ['ge/car.png']);
    assert.equal(drive.counts().download - before, 1);
    assert.ok((await readFile(path.join(target, 'ge/car.png'))).equals(CAR_V2));
    assert.deepEqual(report.keptLocal, ['ge/signs/stop.png']);
    assert.ok((await readFile(path.join(target, 'ge/signs/stop.png'))).equals(PNG), 'the local edit is kept');

    tree.trash('ge/car.png');
    const gone = await pull(site, target);
    assert.deepEqual(gone.removed, ['ge/car.png']);
    assert.equal(await exists(path.join(target, 'ge/car.png')), false);
    assert.equal(await exists(path.join(target, 'mine.png')), true, 'a file this command did not write stays');
    assert.equal(await exists(outside), true, 'nothing outside the target is touched');
    tree.add('ge/car.png', CAR);
  });

  test('a symbolic link inside the target is never written through', async () => {
    const { dir, site, target } = await setup();
    const elsewhere = path.join(dir, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    await mkdir(target, { recursive: true });
    await symlink(elsewhere, path.join(target, 'ge'), 'dir');
    const report = await pull(site, target);
    assert.ok(report.failed.length >= 1);
    assert.ok(
      report.failed.every((f) => f.code === 'ART_PULL_PATH'),
      JSON.stringify(report.failed),
    );
    assert.equal(await exists(path.join(elsewhere, 'car.png')), false);
  });

  test('a target that is a symbolic link is refused; nothing is written through it', async () => {
    const { dir, site, target } = await setup();
    const elsewhere = path.join(dir, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(elsewhere, target, 'dir');
    const refused = (error) => error instanceof ArtPullError && error.code === 'ART_PULL_PATH';
    await assert.rejects(pull(site, target), refused);
    assert.equal(await exists(path.join(elsewhere, MANIFEST_FILE)), false);
    assert.equal(await exists(path.join(elsewhere, 'ge/car.png')), false);
  });

  test('a picture already in place is adopted without a download and never removed', async () => {
    const { site, target } = await setup();
    await mkdir(path.join(target, 'ge/signs'), { recursive: true });
    await writeFile(path.join(target, 'ge/signs/stop.png'), SIGN);
    const before = drive.counts().download;
    const first = await pull(site, target);
    assert.equal(drive.counts().download - before, 1, 'only ge/car.png is downloaded');
    assert.deepEqual(first.downloaded, ['ge/car.png']);
    tree.trash('ge/signs/stop.png');
    const second = await pull(site, target);
    assert.deepEqual(second.removed, []);
    assert.ok((await readFile(path.join(target, 'ge/signs/stop.png'))).equals(SIGN), 'an adopted file stays');
    tree.add('ge/signs/stop.png', SIGN);
  });

  test('a duplicate name or a case-only rename in Drive never removes the local copy', async () => {
    const { site, target } = await setup();
    await pull(site, target);
    const second = tree.add('ge/car.png', CAR_V2);
    const duplicated = await pull(site, target);
    assert.deepEqual(duplicated.removed, []);
    assert.ok(duplicated.skipped.some((s) => s.path === 'ge/car.png'));
    assert.ok((await readFile(path.join(target, 'ge/car.png'))).equals(CAR), 'kept while the name is ambiguous');
    tree.files[second].trashed = true;
    const id = tree.idOf('ge/car.png');
    tree.files[id] = { ...tree.files[id], name: 'Car.png' };
    const renamed = await pull(site, target);
    assert.deepEqual(renamed.removed, [], 'the old spelling is not removed');
    const local = await readFile(path.join(target, 'ge/Car.png')).catch(() => null);
    const old = await readFile(path.join(target, 'ge/car.png')).catch(() => null);
    assert.ok(local !== null || old !== null, 'a copy of the picture stays on disk');
    tree.files[id] = { ...tree.files[id], name: 'car.png' };
  });

  test('a case-only rename with new bytes updates the picture under its new name', async () => {
    const { site, target } = await setup();
    await pull(site, target);
    const id = tree.idOf('ge/car.png');
    tree.set('ge/car.png', CAR_V2);
    tree.files[id] = { ...tree.files[id], name: 'Car.png' };
    const report = await pull(site, target);
    assert.deepEqual([report.downloaded, report.keptLocal, report.removed], [['ge/Car.png'], [], []]);
    assert.ok((await readFile(path.join(target, 'ge/Car.png'))).equals(CAR_V2));
    tree.files[id] = { ...tree.files[id], name: 'car.png' };
    tree.set('ge/car.png', CAR);
  });

  test('a file saved locally while its download runs is left alone', async () => {
    const { site, target } = await setup();
    const local = path.join(target, 'ge/car.png');
    tree.onRequest = (req) => {
      if (!req.url.includes('alt=media') || !req.url.includes(tree.idOf('ge/car.png'))) return;
      mkdirSync(path.dirname(local), { recursive: true });
      writeFileSync(local, PNG);
    };
    try {
      const report = await pull(site, target);
      assert.deepEqual(report.keptLocal, ['ge/car.png']);
      assert.ok(!report.downloaded.includes('ge/car.png'));
      assert.ok((await readFile(local)).equals(PNG), 'the local save wins');
    } finally {
      tree.onRequest = undefined;
    }
  });

  test('a credential in a Drive file name is redacted in the report', async () => {
    const { site, target } = await setup();
    const name = `${SA.key.private_key_id}.png`;
    tree.add(name, CAR);
    const report = await pull(site, target);
    assert.ok(!dump(report).includes(SA.key.private_key_id), dump(report.downloaded));
    tree.trash(name);
  });

  test('art keys: every variant goes to _art/<variant>/<key>.<ext>; --country limits the variants', async () => {
    const { site, target } = await setup();
    const root = path.dirname(target);
    const shared = { default: { drive: tree.idOf('ge/car.png') }, am: { drive: tree.idOf('ge/signs/stop.png') } };
    const library = JSON.stringify({ schema: 'foliwake-art/1', art: { 'overtaking/car': shared } });
    const libraryId = tree.add('art-library.json', library);
    await mkdir(root, { recursive: true });
    const own = { schema: 'foliwake-art/1', art: { 'signs/stop': { ge: { drive: tree.idOf('ge/signs/stop.png') } } } };
    await writeFile(path.join(root, 'art-manifest.json'), JSON.stringify(own));
    try {
      const all = await pull(site, target);
      assert.deepEqual(all.keys.downloaded.sort(), [
        'am/overtaking/car.png',
        'default/overtaking/car.png',
        'ge/signs/stop.png',
      ]);
      assert.ok((await readFile(path.join(root, '_art/default/overtaking/car.png'))).equals(CAR));
      assert.ok((await readFile(path.join(root, '_art/am/overtaking/car.png'))).equals(SIGN));
      const again = await pull(site, target);
      assert.deepEqual([again.keys.downloaded, again.keys.unchanged], [[], 3]);

      const { site: other, target: elsewhere } = await setup();
      await mkdir(path.dirname(elsewhere), { recursive: true });
      await writeFile(path.join(path.dirname(elsewhere), 'art-manifest.json'), JSON.stringify(own));
      const georgian = await pull(other, elsewhere, { countries: ['ge'] });
      assert.deepEqual(georgian.keys.downloaded.sort(), ['default/overtaking/car.png', 'ge/signs/stop.png']);

      // A key that cannot be resolved any more: reported, and its earlier files are kept (nothing is removed).
      const broken = { default: { drive: 'missingFile00000000000' } };
      tree.set('art-library.json', JSON.stringify({ schema: 'foliwake-art/1', art: { 'overtaking/car': broken } }));
      const failing = await pull(site, target);
      assert.deepEqual(failing.keys.removed, []);
      assert.ok(
        failing.keys.skipped.some((s) => s.path === 'art:overtaking/car'),
        JSON.stringify(failing.keys),
      );
      assert.equal(await exists(path.join(root, '_art/default/overtaking/car.png')), true);

      // A first pull that only meets broken keys still says why nothing was copied.
      const { site: fresh, target: empty } = await setup();
      const first = await pull(fresh, empty);
      assert.ok(first.keys.skipped.some((s) => s.path === 'art:overtaking/car'));
    } finally {
      tree.trash('art-library.json');
      assert.ok(libraryId);
    }
  });

  test('art keys: a manifest entry outside the art folder is skipped and never downloaded', async () => {
    const { site, target } = await setup();
    const root = path.dirname(target);
    const elsewhere = 'pullElsewhere00000xyz';
    tree.files[elsewhere] = { name: 'Other site', mimeType: FOLDER_MIME, parents: [] };
    const secret = tree.add('pull-other/secret.png', CAR_V2);
    tree.files[tree.folder('pull-other')].parents = [elsewhere];
    const pinned = { drive: secret, sha256: sha256(CAR_V2), type: 'png' };
    const art = { 'leak/unpinned': { default: { drive: secret } }, 'leak/pinned': { default: pinned } };
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'art-manifest.json'), JSON.stringify({ schema: 'foliwake-art/1', art }));
    const before = drive.downloads().filter((id) => id === secret).length;
    const report = await pull(site, target);
    const skipped = report.keys.skipped.filter((s) => /is not inside the Drive art folder/.test(s.reason));
    assert.deepEqual(skipped.map((s) => s.path).sort(), ['art:leak/pinned', 'art:leak/unpinned']);
    assert.deepEqual(report.keys.downloaded, []);
    assert.equal(drive.downloads().filter((id) => id === secret).length, before);
  });

  test('refused: a source without driveImages, a folder that is not shared', async () => {
    const refusedWith = (code) => (error) => error instanceof ArtPullError && error.code === code;
    const plain = await setup();
    const [source] = plain.site.sources;
    const { driveImages: _none, ...settings } = source.settings;
    const site = { ...plain.site, sources: [{ ...source, settings }] };
    await assert.rejects(pull(site, plain.target), refusedWith('SOURCE_CONFIG_INVALID'));
    const unshared = await setup({ auth: 'service-account', folderId: 'notShared0000000000' });
    await assert.rejects(pull(unshared.site, unshared.target), refusedWith('SOURCE_UNAVAILABLE'));
  });
});
