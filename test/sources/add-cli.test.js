// `foliwake source add` through the real launcher, with no network: a Google Drive source whose key
// is not set yet (the check says so before anything is contacted). --check-only saves nothing;
// --yes saves after the check; the same command again is unchanged; a problem of the entry exits 1.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

import { REPO, removeDir, tempDir } from './helpers.js';

const CLI = path.join(REPO, 'src/cli/foliwake.js');
const FOLDER = 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp_q-r';
const KEY = ['--key', 'GOOGLE_SA_KEY'];
let dir;
let file;

before(async () => {
  dir = await tempDir('add-cli');
  await mkdir(path.join(dir, 'content'), { recursive: true });
  const site = {
    id: 'a',
    code: { root: '.', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } }],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-never-${process.pid}` },
    stateDir: './state',
    liveHosts: ['a.localhost'],
    previewBaseHost: 'preview.a.localhost',
  };
  file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, JSON.stringify({ version: 1, sites: [site] }));
});
after(() => removeDir(dir));

async function add(args, { key = KEY } = {}) {
  const env = { ...process.env, NODE_NO_WARNINGS: '1' };
  delete env.FOLIWAKE_SERVER;
  delete env.GOOGLE_SA_KEY;
  const all = [CLI, 'source', 'add', ...args, ...key, '--config', file];
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, all, { cwd: dir, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

const sourceIds = async () => JSON.parse(await readFile(file, 'utf8')).sites[0].sources.map((s) => s.id);

test('--check-only: the check, nothing saved, exit 1 while the key is not set', async () => {
  const out = await add(['--id', 'lessons', '--owns', '/lessons', '--folder', FOLDER, '--check-only']);
  assert.equal(out.code, 1, out.stderr);
  assert.match(out.stdout, /serviceAccountKey → GOOGLE_SA_KEY: not set/);
  assert.deepEqual(await sourceIds(), ['content']);
});

test('--yes refused while the key is not set; --force saves (file-id); again: unchanged; next steps name the key', async () => {
  const unchecked = await add(['--id', 'lessons', '--owns', '/lessons', '--folder', FOLDER, '--yes']);
  assert.equal(unchecked.code, 1, unchecked.stderr);
  assert.match(unchecked.stderr, /The connection check failed; nothing was saved/);
  assert.deepEqual(await sourceIds(), ['content']);
  const saved = await add(['--id', 'lessons', '--owns', '/lessons', '--folder', FOLDER, '--yes', '--force']);
  assert.equal(saved.code, 0, saved.stderr);
  assert.match(saved.stdout, /Saved source lessons \(google-drive-markdown, owns \/lessons\)/);
  assert.match(saved.stdout, /Next: Set the credential GOOGLE_SA_KEY/);
  const written = JSON.parse(await readFile(file, 'utf8')).sites[0].sources[1];
  assert.deepEqual(written.settings, {
    auth: 'service-account',
    folderId: '1AbCdEfGhIjKlMnOp_q-r',
    identity: 'file-id',
  });
  const again = await add(['--id', 'lessons', '--owns', '/lessons', '--folder', FOLDER, '--yes', '--force', '--json']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).saved.unchanged, true);
});

test("refusals: a file link (exit 2), another source's path (exit 1), no terminal without --yes", async () => {
  const link = await add([
    '--id',
    'x',
    '--owns',
    '/x',
    '--folder',
    'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp_q-r/view',
  ]);
  assert.equal(link.code, 2);
  assert.match(link.stderr, /file link/);
  const overlap = await add(['--id', 'other', '--owns', '=/', '--folder', FOLDER]);
  assert.equal(overlap.code, 1);
  assert.match(overlap.stdout, /sources\.other\.owns: /);
  const unasked = await add(['--id', 'third', '--owns', '/third', '--folder', FOLDER, '--force']);
  assert.equal(unasked.code, 2);
  assert.match(unasked.stderr, /--yes/);
});

// The command's own default key name (@foliwake/cli 0.13) starts with FOLIWAKE_, which only the engine
// may use (src/credentials/reserved.ts): the entry is refused with the fix until the command's default changes.
test('without --key: the default name FOLIWAKE_GOOGLE_SA_KEY is reserved, refused with the fix, nothing saved', async () => {
  const out = await add(['--id', 'defaulted', '--owns', '/defaulted', '--folder', FOLDER, '--check-only'], { key: [] });
  assert.equal(out.code, 1, out.stderr);
  assert.match(
    `${out.stdout}${out.stderr}`,
    /FOLIWAKE_GOOGLE_SA_KEY is reserved for Foliwake itself[^\n]*a name of its own/,
  );
  assert.ok(!(await sourceIds()).includes('defaulted'));
});
