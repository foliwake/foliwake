// What the `foliwake asset` commands must not do to a user's files: write a pointer for a file that changed while it
// was uploaded, leave the project through a symbolic link or `..`, remove a file that another process made, or change a
// `.gitignore` that needs no change.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { addAsset, assetStatus, fetchAssets } from '../../dist/files/local/assets.js';
import { openBlobCache } from '../../dist/files/local/blob-cache.js';
import { pushAssets } from '../../dist/files/local/folder-assets.js';
import { folderFiles, pathInProject } from '../../dist/files/local/folder.js';
import { openHashCache } from '../../dist/files/local/hash-cache.js';
import { writeIndex } from '../../dist/files/local/hash-index.js';
import { ignoreInGit, writePointerFile } from '../../dist/files/local/pointer-files.js';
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
  test('a link at its root is refused by every command, also with a slash after it; nothing is written', async () => {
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

  test('a path inside the project comes back as its one real place; one that leads outside is refused', async () => {
    const outside = await folderWith({ 'content/a.mp3': 'x' });
    const project = await folderWith({ 'content/a.mp3': 'x', '..data/a.mp3': 'x' });
    const sibling = `${project}-2`;
    await mkdir(sibling);
    await symlink(outside, path.join(project, 'away'));
    const alias = path.join(work, `alias-${path.basename(project)}`);
    await symlink(project, alias);
    const content = path.join(project, 'content');
    const places = {
      content: ['content', './content/', 'nothing/../content', content, path.join(alias, 'content')],
      'content/a.mp3': ['content/a.mp3', 'content//./a.mp3'],
      '..data': ['..data'],
      '': ['.', '', project],
    };
    for (const [place, spellings] of Object.entries(places)) {
      for (const each of spellings) assert.equal(await pathInProject(each, project), path.join(project, place), each);
    }
    assert.equal(await pathInProject('content', alias), content, 'a project reached through a link');
    assert.equal(await pathInProject('.', alias), project);
    const beyond = ['..', '../', sibling, outside, 'away', 'away/content', 'away/content/a.mp3', 'content/../..', '/'];
    for (const each of beyond) await assert.rejects(pathInProject(each, project), /outside/, each);
    await assert.rejects(pathInProject('nothing', project), /nothing does not exist/);
  });

  test('a link inside the project keeps its name at the end of a path, so that it is refused as a link', async () => {
    const project = await folderWith({ 'real/a.mp3': mp3Bytes(2 * KB) });
    await symlink('real', path.join(project, 'content'));
    await symlink('a.mp3', path.join(project, 'real', 'b.mp3'));
    assert.equal(await pathInProject('content', project), path.join(project, 'content'));
    assert.equal(await pathInProject('content/a.mp3', project), path.join(project, 'real/a.mp3'));
    await assert.rejects(folderFiles(await pathInProject('content/', project)), /symbolic link/);
    const linked = await pathInProject('content/b.mp3', project);
    await assert.rejects(addAsset(t.client(), linked), /not a regular file/);
  });

  test('a link to the project itself is refused as a link, inside the project and beside it', async () => {
    const audio = mp3Bytes(20 * KB);
    const project = await folderWith({ 'a.mp3': audio, 'b.mp3.ptr': pointerBytes(pointerOf(audio)) });
    await symlink('.', path.join(project, 'self'));
    const before = await readdir(project);
    assert.equal(await pathInProject('self', project), path.join(project, 'self'));
    for (const command of [['push'], ['status'], ['fetch', '--beside']]) {
      for (const spelling of ['self', './self/', path.join(project, 'self')]) {
        const { code, stderr } = await signedIn(project, [command[0], spelling, ...command.slice(1)]);
        assert.equal(code, 1, `${command[0]} ${spelling}: ${stderr}`);
        assert.match(stderr, /symbolic link/);
      }
    }
    assert.deepEqual(await readdir(project), before);
    const beside = `${project}-link`;
    await symlink(project, beside);
    await assert.rejects(pathInProject(beside, project), /outside/);
  });

  test('fetch --file without a pointer exits 2 before any request', async () => {
    const audio = mp3Bytes(2 * KB);
    const project = await folderWith({ 'content/a.mp3.ptr': pointerBytes(pointerOf(audio)), 'content/b.mp3': audio });
    const asked = [];
    const server = http.createServer((req, res) => {
      asked.push(req.url);
      res.writeHead(500).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const environment = { FOLIWAKE_SERVER: origin, FOLIWAKE_TOKEN: 'test-key' };
      const fetchFile = (file) => run(project, ['fetch', '--site', 'acme', '--file', file], environment);
      for (const file of ['content/b.mp3', 'content/none.mp3']) {
        const { code, stderr } = await fetchFile(file);
        assert.equal(code, 2, stderr);
        assert.match(stderr, new RegExp(`${file}\\.ptr does not exist`));
      }
      assert.deepEqual(asked, []);
      assert.equal((await fetchFile('content/a.mp3')).code, 1);
      assert.equal(asked.length, 1, 'with a pointer the same command line does ask this server');
    } finally {
      server.close();
    }
  });

  // `sub/away/../a.mp3` is sub/a.mp3 to a program that shortens the text, and x/a.mp3 to the file system.
  async function ambiguousProject() {
    const [meant, other] = [mp3Bytes(20 * KB), mp3Bytes(20 * KB)];
    const files = { '.git/HEAD': 'x', 'sub/a.mp3': meant, 'x/a.mp3': other, 'x/deep/keep.txt': 'x' };
    const project = await folderWith(files);
    await symlink('../x/deep', path.join(project, 'sub', 'away'));
    return { project, meant, other };
  }

  test('add with `..` after a link: one file is checked, uploaded, pointed to and ignored', async () => {
    const { project, meant } = await ambiguousProject();
    const store = createMemoryStore();
    t.use(store);
    const { code, stdout, stderr } = await signedIn(project, ['add', 'sub/away/../a.mp3']);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /^sub\/a\.mp3\.ptr: /);
    assert.deepEqual(await readFile(path.join(project, 'sub/a.mp3.ptr')), pointerBytes(pointerOf(meant)));
    assert.equal(await readFile(path.join(project, 'sub/.gitignore'), 'utf8'), '/a.mp3\n');
    assert.deepEqual((await readdir(path.join(project, 'x'))).sort(), ['a.mp3', 'deep']);
    const stored = store.keys().filter((key) => key.startsWith('media/'));
    assert.deepEqual(stored, [`media/${sha256Of(meant)}.mp3`]);
  });

  test('push, status and fetch with `..` after a link work in the one folder that was checked', async () => {
    const { project, meant, other } = await ambiguousProject();
    const folder = 'sub/away/..';
    const pushed = await signedIn(project, ['push', folder, '--assets-over', '1024']);
    assert.equal(pushed.code, 0, pushed.stderr);
    assert.match(pushed.stdout, /^wrote sub\/a\.mp3\.ptr$/m);
    assert.deepEqual((await readdir(path.join(project, 'x'))).sort(), ['a.mp3', 'deep']);
    const status = await signedIn(project, ['status', folder]);
    assert.match(status.stdout, /^a\.mp3: present/);
    await writeFile(path.join(project, 'x/a.mp3.ptr'), pointerBytes(pointerOf(other)));
    await rm(path.join(project, 'sub/a.mp3'));
    const fetched = await signedIn(project, ['fetch', folder, '--file', 'sub/away/../a.mp3', '--beside']);
    assert.equal(fetched.code, 0, fetched.stderr);
    assert.deepEqual(await readFile(path.join(project, 'sub/a.mp3')), meant);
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

  /** A command against the test's server. */
  const signedIn = (cwd, args) =>
    run(cwd, [...args, '--site', 'acme'], { FOLIWAKE_SERVER: t.api.base, FOLIWAKE_TOKEN: t.ownerKey });

  function run(cwd, args, server = {}) {
    const env = { ...process.env, HOME: work, FOLIWAKE_CONFIG_DIR: path.join(work, 'config') };
    for (const name of ['FOLIWAKE_SERVER', 'FOLIWAKE_TOKEN']) delete env[name];
    Object.assign(env, server);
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

  test('a pointer and a file that fetch installs have the usual mode, the hash index only its owner', async () => {
    const audio = mp3Bytes(20 * KB);
    const root = await folderWith({ plain: 'x', 'a.mp3': audio });
    const modeOf = async (name) => (await stat(path.join(root, name))).mode;
    const usual = await modeOf('plain');
    await addAsset(t.client(), path.join(root, 'a.mp3'));
    assert.equal(await modeOf('a.mp3.ptr'), usual);
    await rm(path.join(root, 'a.mp3'));
    const { fetched } = await fetchAssets(t.client(), root, { beside: true });
    assert.equal(fetched[0].beside, true, 'installed now');
    assert.equal(await modeOf('a.mp3'), usual);
    await writeIndex(path.join(root, 'index.json'), Buffer.from('key'), new Map());
    assert.equal((await modeOf('index.json')) & 0o777, 0o600);
  });
});

describe('the ignore rule of a stored file', () => {
  const git = (cwd, ...args) => promisify(execFile)('git', args, { cwd, timeout: 20_000 });

  async function repositoryWith(files) {
    const root = await folderWith(files);
    await git(root, 'init', '-q');
    return root;
  }

  const ruleOf = (root, file = '.gitignore') => readFile(path.join(root, file), 'utf8').catch(() => null);

  test('a file that git already ignores changes no .gitignore: a pattern here, above, or in info/exclude', async () => {
    const bytes = 'x';
    const here = await repositoryWith({ '.gitignore': '*.fwix\n', 'a.fwix': bytes });
    assert.equal(await ignoreInGit(path.join(here, 'a.fwix')), false);
    assert.equal(await ruleOf(here), '*.fwix\n');
    const above = await repositoryWith({ '.gitignore': '/content/data/\n', 'content/data/a.fwix': bytes });
    assert.equal(await ignoreInGit(path.join(above, 'content/data/a.fwix')), false);
    assert.equal(await ruleOf(above, 'content/data/.gitignore'), null);
    const excluded = await repositoryWith({ 'a.fwix': bytes });
    await writeFile(path.join(excluded, '.git/info/exclude'), 'a.fwix\n');
    assert.equal(await ignoreInGit(path.join(excluded, 'a.fwix')), false);
    assert.equal(await ruleOf(excluded), null);
  });

  test('a file that git does not ignore gets its line, once, also when a later rule takes it back', async () => {
    const cases = { 'a.fwix': '*.mp3\n', 'b.fwix': '*.fwix\n!b.fwix\n', ':(top)c.fwix': '', '[d]*.fwix': '', '-q': '' };
    for (const [name, rules] of Object.entries(cases)) {
      const root = await repositoryWith({ '.gitignore': rules, [name]: 'x' });
      assert.equal(await ignoreInGit(path.join(root, name)), true, name);
      const written = await ruleOf(root);
      assert.ok(written.startsWith(rules) && written.length > rules.length, name);
      const { stdout } = await git(root, 'status', '--porcelain', '--untracked-files=all');
      assert.equal(stdout, '?? .gitignore\n', `${name} is ignored now`);
      assert.equal(await ignoreInGit(path.join(root, name)), false, name);
      assert.equal(await ruleOf(root), written, name);
    }
  });

  test('its own line, taken back by a later rule, is written again at the end', async () => {
    const root = await repositoryWith({ '.gitignore': '/a.fwix\n!*.fwix\n', 'a.fwix': 'x' });
    assert.equal(await ignoreInGit(path.join(root, 'a.fwix')), true);
    assert.equal(await ruleOf(root), '/a.fwix\n!*.fwix\n/a.fwix\n');
    const { stdout } = await git(root, 'status', '--porcelain', '--untracked-files=all');
    assert.equal(stdout, '?? .gitignore\n');
    assert.equal(await ignoreInGit(path.join(root, 'a.fwix')), false);
  });

  test('a tracked file that a pattern covers changes no .gitignore either', async () => {
    const root = await repositoryWith({ '.gitignore': '*.fwix\n', 'a.fwix': 'x' });
    await git(root, 'add', '--force', 'a.fwix');
    assert.equal(await ignoreInGit(path.join(root, 'a.fwix')), false);
    assert.equal(await ruleOf(root), '*.fwix\n');
  });

  test('asset add in such a repository leaves the checkout as it was, but for the pointer', async () => {
    const root = await repositoryWith({ '.gitignore': '*.mp3\n', 'a.mp3': mp3Bytes(2 * KB) });
    const added = await addAsset(t.client(), path.join(root, 'a.mp3'));
    assert.equal(added.ignored, false);
    const { stdout } = await git(root, 'status', '--porcelain');
    assert.equal(stdout, '?? .gitignore\n?? a.mp3.ptr\n');
    assert.equal(await ruleOf(root), '*.mp3\n');
  });

  test('without a usable git, or outside a working tree, it is as before', async () => {
    const broken = await folderWith({ '.git/HEAD': 'x', '.gitignore': '*.fwix\n', 'a.fwix': 'x' });
    assert.equal(await ignoreInGit(path.join(broken, 'a.fwix')), true);
    assert.equal(await ruleOf(broken), '*.fwix\n/a.fwix\n');
    assert.equal(await ignoreInGit(path.join(broken, 'a.fwix')), false, 'its line is there');
    assert.equal(await ruleOf(broken), '*.fwix\n/a.fwix\n');
    const repository = await repositoryWith({ 'a.fwix': 'x' });
    const { PATH } = process.env;
    try {
      process.env.PATH = path.join(work, 'no-programs');
      assert.equal(await ignoreInGit(path.join(repository, 'a.fwix')), true);
    } finally {
      process.env.PATH = PATH;
    }
    const plain = await folderWith({ 'a.fwix': 'x' });
    assert.equal(await ignoreInGit(path.join(plain, 'a.fwix')), false);
    assert.equal(await ruleOf(plain), null);
  });
});
