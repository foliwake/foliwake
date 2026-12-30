// `foliwake credential set|list|rm` through the real launcher: the value comes from a file or
// stdin, never an argument, and never appears in what the command prints (text or --json).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(REPO, 'src/cli/foliwake.js');
const SECRET = 'cli-credential-value-0123456789';
let dir;
let env;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-credential-cli-'));
  const site = {
    id: 'a',
    code: { root: '.', repository: null },
    sources: [
      { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
      {
        id: 'docs',
        plugin: 'git-markdown',
        owns: ['/docs'],
        settings: { repository: 'https://github.com/acme/docs', branch: 'main' },
        credentials: { token: 'DOCS_TOKEN' },
      },
    ],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-never-${process.pid}` },
    stateDir: './state',
    liveHosts: ['a.localhost'],
    previewBaseHost: 'preview.a.localhost',
  };
  await writeFile(path.join(dir, 'foliwake.config.json'), JSON.stringify({ version: 1, sites: [site] }));
  await writeFile(path.join(dir, 'token.txt'), `${SECRET}\n`);
  env = { ...process.env, FOLIWAKE_CREDENTIALS_DIR: path.join(dir, 'credentials'), NODE_NO_WARNINGS: '1' };
  delete env.FOLIWAKE_SERVER;
});
after(() => rm(dir, { recursive: true, force: true }));

async function cli(args) {
  const all = [CLI, ...args, '--config', path.join(dir, 'foliwake.config.json')];
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, all, { cwd: dir, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

function cliWithStdin(args, input) {
  const all = [CLI, ...args, '--config', path.join(dir, 'foliwake.config.json')];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, all, { cwd: dir, env });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(input);
  });
}

test('set from a file, list, refusal to remove while used; the value never printed', async () => {
  const set = await cli(['credential', 'set', 'DOCS_TOKEN', '--from-file', 'token.txt']);
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /Stored DOCS_TOKEN/);
  assert.equal((await stat(path.join(dir, 'credentials', 'DOCS_TOKEN.json'))).mode & 0o777, 0o600);
  const list = await cli(['credential', 'list', '--json']);
  assert.equal(list.code, 0, list.stderr);
  const entry = JSON.parse(list.stdout).credentials.find((c) => c.name === 'DOCS_TOKEN');
  assert.deepEqual(
    [entry.set, entry.source, entry.usedBy],
    [true, 'file', [{ site: 'a', source: 'docs', field: 'token' }]],
  );
  const text = await cli(['credential', 'list']);
  assert.match(text.stdout, /DOCS_TOKEN: set \(file\).*used by a\/docs/);
  const removal = await cli(['credential', 'rm', 'DOCS_TOKEN', '--yes']);
  assert.equal(removal.code, 1);
  assert.match(removal.stderr, /CREDENTIAL_IN_USE/);
  for (const out of [set, list, text, removal]) assert.ok(!`${out.stdout}${out.stderr}`.includes(SECRET));
});

test('set from stdin; without --from-file or --from-stdin the command refuses (exit 2)', async () => {
  const piped = await cliWithStdin(['credential', 'set', 'OTHER_TOKEN', '--from-stdin', '--json'], `${SECRET}-2`);
  assert.equal(piped.code, 0);
  assert.ok(!piped.stdout.includes(SECRET));
  assert.equal(JSON.parse(piped.stdout).name, 'OTHER_TOKEN');
  const bare = await cli(['credential', 'set', 'OTHER_TOKEN']);
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /Give the value with --from-file/);
  const removed = await cli(['credential', 'rm', 'OTHER_TOKEN', '--yes', '--json']);
  assert.deepEqual(JSON.parse(removed.stdout), { name: 'OTHER_TOKEN', removed: true, stillSetByEnv: false });
});
