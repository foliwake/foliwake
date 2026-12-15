// What the `foliwake asset` commands must not do to a user's files: write a pointer for a file that changed while it
// was uploaded, leave the project through a symbolic link or `..`, or remove a file that another process made.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { addAsset, assetStatus, fetchAssets } from '../../dist/files/local/assets.js';
import { openBlobCache } from '../../dist/files/local/blob-cache.js';
import { pushAssets } from '../../dist/files/local/folder-assets.js';
import { folderFiles, pathInProject } from '../../dist/files/local/folder.js';
import { openHashCache } from '../../dist/files/local/hash-cache.js';
import { writeIndex } from '../../dist/files/local/hash-index.js';
import { writePointerFile } from '../../dist/files/local/pointer-files.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { mp3Bytes, sha256Of, startUploadApi } from './upload-helpers.js';

const KB = 1024;
const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));

let t;
let work;
before(async () => {
  t = await startUploadApi({ partBytes: 64 * KB });
  work = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-asset-safety-')));
  process.env.FOLIWAKE_CACHE_DIR = path.join(work, 'user-cache');
});
after(async () => {
  delete process.env.FOLIWAKE_CACHE_DIR;
  await t?.close();
  await rm(work, { recursive: true, force: true });
});
beforeEach(() => t.use(createMemoryStore()));

async function folderWith(files) {
  const root = await mkdtemp(path.join(work, 'folder-'));
  for (const [file, bytes] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), bytes);
  }
  return root;
}

const pointerOf = (bytes) => ({ sha256: sha256Of(bytes), bytes: bytes.length, type: 'audio/mpeg' });
const pushOptions = async () => ({
  cache: await openHashCache({ indexFile: path.join(work, 'index.json'), trust: false }),
  thresholdBytes: 10 * KB,
});

describe('asset add, when the file changes while it is uploaded', () => {
  const changes = {
    'grows after its last part': (audio) => Buffer.concat([audio, Buffer.from('more')]),
    'has other bytes of the same size': (audio) => mp3Bytes(audio.length),
  };
  for (const [name, changed] of Object.entries(changes)) {
    test(`${name}: no pointer, no ignore rule, and an older pointer stays`, async () => {
      const audio = mp3Bytes(150 * KB);
      const older = pointerBytes(pointerOf(mp3Bytes(10)));
      const root = await folderWith({ '.git/HEAD': 'x', 'a.mp3': audio, 'b.mp3': audio, 'b.mp3.ptr': older });
      for (const file of ['a.mp3', 'b.mp3']) {
        const absolute = path.join(root, file);
        t.use(createMemoryStore());
        const client = t.client(t.ownerKey, { fetch: changingAtCompletion(absolute, changed(audio)) });
        await assert.rejects(addAsset(client, absolute), /changed while it was uploaded.*asset add.* again/);
      }
      await assert.rejects(readFile(path.join(root, 'a.mp3.ptr')), { code: 'ENOENT' });
      assert.deepEqual(await readFile(path.join(root, 'b.mp3.ptr')), older);
      await assert.rejects(readFile(path.join(root, '.gitignore')), { code: 'ENOENT' });
      assert.equal((await addAsset(t.client(), path.join(root, 'a.mp3'))).pointer, path.join(root, 'a.mp3.ptr'));
    });
  }

  /** The network of the client; the file gets `bytes` once every part was sent. */
  function changingAtCompletion(file, bytes) {
    return async (url, init) => {
      if (String(url).endsWith('/complete')) await writeFile(file, bytes);
      return fetch(url, init);
    };
  }
});

describe('the folder of a command', () => {
  test('a link at its root is refused by every command, with a slash after it too, and nothing is written', async () => {
    const audio = mp3Bytes(20 * KB);
    const outside = await folderWith({ '.git/HEAD': 'x', 'a.mp3': audio, 'b.mp3.ptr': pointerBytes(pointerOf(audio)) });
    const before = await readdir(outside);
    const project = await folderWith({});
    const linked = path.join(project, 'content');
    await symlink(outside, linked);
    for (const root of [linked, `${linked}/`]) {
      const refused = /symbolic link/;
      await assert.rejects(folderFiles(root), refused);
      await assert.rejects(assetStatus(t.client(), root), refused);
      await assert.rejects(fetchAssets(t.client(), root, { beside: true }), refused);
      await assert.rejects(pushAssets(t.client(), root, await pushOptions()), refused);
    }
    assert.deepEqual(await readdir(outside), before);
  });

  test('a file that is a link is not added', async () => {
    const root = await folderWith({ 'real.mp3': mp3Bytes(2 * KB) });
    await symlink(path.join(root, 'real.mp3'), path.join(root, 'a.mp3'));
    await assert.rejects(addAsset(t.client(), path.join(root, 'a.mp3')), /not a regular file/);
    await assert.rejects(readFile(path.join(root, 'a.mp3.ptr')), { code: 'ENOENT' });
  });

  test('a path inside the project is taken as it was written; one that leads outside is refused', async () => {
    const outside = await folderWith({ 'content/a.mp3': 'x' });
    const project = await folderWith({ 'content/a.mp3': 'x', '..data/a.mp3': 'x' });
    const sibling = `${project}-2`;
    await mkdir(sibling);
    await symlink(outside, path.join(project, 'away'));
    await symlink(project, path.join(work, `alias-${path.basename(project)}`));
    const alias = path.join(work, `alias-${path.basename(project)}`, 'content');
    for (const inside of [
      'content',
      '.',
      './content/',
      'content/a.mp3',
      '..data',
      path.join(project, 'content'),
      alias,
    ]) {
      assert.equal(await pathInProject(inside, project), inside);
    }
    const beyond = ['..', '../', sibling, outside, 'away', 'away/content', 'away/content/a.mp3', 'content/../..', '/'];
    for (const each of beyond) await assert.rejects(pathInProject(each, project), /outside/, each);
    await assert.rejects(pathInProject('nothing', project), /nothing does not exist/);
  });

  test('each command refuses a path outside the folder it runs in, before it asks for a server', async () => {
    const outside = await folderWith({ 'a.mp3': mp3Bytes(2 * KB) });
    const project = await folderWith({ 'content/p.md': '# P\n' });
    const relative = path.relative(project, outside);
    const commands = [
      ['add', `${relative}/a.mp3`],
      ['fetch', relative, '--beside'],
      ['push', relative],
      ['status', outside],
    ];
    for (const args of commands) {
      const { code, stderr } = await run(project, args);
      assert.equal(code, 2, `${args[0]}: ${stderr}`);
      assert.match(stderr, /outside this folder/);
    }
    const inside = await run(project, ['status']);
    assert.match(inside.stderr, /Name a server/, 'the default folder passes');
    assert.deepEqual(await readdir(outside), ['a.mp3']);
  });

  function run(cwd, args) {
    const env = { ...process.env, HOME: work, FOLIWAKE_CONFIG_DIR: path.join(work, 'config') };
    for (const name of ['FOLIWAKE_SERVER', 'FOLIWAKE_TOKEN']) delete env[name];
    return new Promise((resolve) => {
      const options = { cwd, env, timeout: 60_000 };
      execFile(process.execPath, [CLI, 'asset', ...args], options, (error, stdout, stderr) => {
        resolve({ code: error ? error.code : 0, stdout, stderr });
      });
    });
  }
});

describe('temporary files', () => {
  const FOREIGN = 'made by another process';
  const NOW = 1_800_000_000_000;

  /** Files at the names this process would have used at that moment, if its names could be foreseen. */
  async function foreseen(names) {
    for (const name of names) await writeFile(name, FOREIGN);
    return async () => {
      for (const name of names) assert.equal(await readFile(name, 'utf8'), FOREIGN, name);
    };
  }

  test('a fetch beside a pointer leaves a file at a foreseeable name alone, and succeeds', async () => {
    const audio = mp3Bytes(20 * KB);
    const root = await folderWith({ 'a.mp3': audio });
    await addAsset(t.client(), path.join(root, 'a.mp3'));
    await rm(path.join(root, 'a.mp3'));
    const intact = await foreseen([path.join(root, `.a.mp3.${process.pid}.tmp`)]);
    const { fetched } = await fetchAssets(t.client(), root, { beside: true });
    assert.deepEqual(fetched, [{ path: 'a.mp3', downloaded: true, beside: true }]);
    await intact();
    assert.deepEqual((await readdir(root)).sort(), [`.a.mp3.${process.pid}.tmp`, 'a.mp3', 'a.mp3.ptr']);
  });

  test('the cache, the pointer and the hash index leave such files alone too', async (context) => {
    context.mock.method(Date, 'now', () => NOW);
    const root = await folderWith({});
    const bytes = Buffer.from('cached');
    const cache = openBlobCache(path.join(root, 'files'));
    const cached = cache.pathOf(sha256Of(bytes));
    await mkdir(path.dirname(cached), { recursive: true });
    const index = path.join(root, 'index.json');
    const suffix = `${process.pid}.${NOW}.tmp`;
    const names = [`${cached}.${suffix}`, path.join(root, `.a.mp3.ptr.${suffix}`), `${index}.${suffix}`];
    const intact = await foreseen(names);
    await cache.put(sha256Of(bytes), bytes.length, Readable.from([bytes]));
    await writePointerFile(path.join(root, 'a.mp3'), pointerOf(bytes));
    await writeIndex(index, Buffer.from('key'), new Map());
    await intact();
    assert.deepEqual(await readFile(cached), bytes);
    assert.deepEqual(await readFile(path.join(root, 'a.mp3.ptr')), pointerBytes(pointerOf(bytes)));
    assert.deepEqual(JSON.parse(await readFile(index, 'utf8')).entries, {});
  });

  test('a failed write leaves nothing of its own behind', async () => {
    const root = await folderWith({});
    const cache = openBlobCache(root);
    const bytes = Buffer.from('cached');
    const wrong = cache.put(sha256Of(bytes), bytes.length, Readable.from([Buffer.from('damage')]));
    await assert.rejects(wrong, /nothing was kept/);
    assert.deepEqual(await readdir(path.dirname(cache.pathOf(sha256Of(bytes)))), []);
    await mkdir(path.join(root, 'a.mp3.ptr')); // the pointer cannot be renamed over a folder
    await assert.rejects(writePointerFile(path.join(root, 'a.mp3'), pointerOf(bytes)));
    assert.deepEqual((await readdir(root)).sort(), ['a.mp3.ptr', 'sha256']);
  });

  test('a pointer and an installed file have the usual mode, the hash index only its owner', async () => {
    const root = await folderWith({ plain: 'x' });
    const usual = (await stat(path.join(root, 'plain'))).mode;
    const modeOf = async (name) => (await stat(path.join(root, name))).mode;
    await writePointerFile(path.join(root, 'a.mp3'), pointerOf(Buffer.from('x')));
    assert.equal(await modeOf('a.mp3.ptr'), usual);
    await writeIndex(path.join(root, 'index.json'), Buffer.from('key'), new Map());
    assert.equal((await modeOf('index.json')) & 0o777, 0o600);
  });
});
