// Which configuration `foliwake index build` checks rows against in the server image. The image sets
// FOLIWAKE_CONFIG to the server's own file (<FOLIWAKE_DATA_DIR>/foliwake.config.json) for every command. That is
// nobody's choice: the configuration of the folder comes first, and a missing server file is no configuration.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { documentText } from './fixtures.js';

const T = { timeout: 90_000 };
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');
const ROWS = 'id,name,lat,lng,hours,is_public\na1,Depot,1.5,2.5,"{""mon"":""9-5""}",true\n';
const site = (token) => ({
  id: 'demo',
  code: { root: '.', repository: null },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test-unused' },
  stateDir: './.foliwake',
  liveHosts: ['127.0.0.1'],
  previewBaseHost: 'localhost',
  ...(token === undefined ? {} : { previewTokenEnv: token }),
});
const PROJECT = { version: 1, sites: [{ id: 'demo', code: { root: '.' }, sources: site().sources }] };

let root;
let project;
let data;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-index-preset-'));
  project = path.join(root, 'project');
  data = path.join(root, 'data');
  for (const dir of [project, data]) await mkdir(dir);
  await writeFile(path.join(project, 'rows.csv'), ROWS);
  await writeFile(path.join(project, 'd.json'), documentText());
  const digest = /sha256:[0-9a-f]{64}/.exec((await build({})).out)?.[0];
  assert.ok(digest, 'the refusal names the digest of the schema');
  await writeFile(
    path.join(project, 'd.json'),
    documentText((d) => ({ ...d, acceptedSchema: digest })),
  );
});
after(() => rm(root, { recursive: true, force: true }));

const ARGS = ['index', 'build', 'rows.csv', '--dataset', 'd.json', '--file', 'stores', '--out', 'o.fwix'];

function build(env, ...more) {
  const options = { cwd: project, env: { PATH: process.env.PATH, HOME: root, ...env }, timeout: 60_000 };
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...ARGS, ...more],
      { ...options, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, out: `${stdout}${stderr}` }),
    );
  });
}

const serverFile = () => path.join(data, 'foliwake.config.json');
const image = () => ({ FOLIWAKE_DATA_DIR: data, FOLIWAKE_CONFIG: serverFile() });
const folderFile = () => path.join(project, 'foliwake.config.json');
const write = (file, config) => writeFile(file, JSON.stringify(config));

test('a folder without a configuration builds although the server file is not there', T, async () => {
  const built = await build(image());
  assert.equal(built.code, 0, built.out);
  assert.match(built.out, /no secret check/);
});

test('the configuration of the project folder comes before the server file', T, async () => {
  await write(folderFile(), PROJECT);
  try {
    const alone = await build(image());
    assert.equal(alone.code, 0, alone.out);
    assert.doesNotMatch(alone.out, /no secret check/);
    await writeFile(serverFile(), 'not a configuration: reading it would stop the build');
    const beside = await build(image());
    assert.equal(beside.code, 0, beside.out);
  } finally {
    await rm(folderFile(), { force: true });
    await rm(serverFile(), { force: true });
  }
});

test('in a folder without one, the server file that exists still guards its credentials', T, async () => {
  await write(serverFile(), { version: 1, sites: [site('SERVER_TOKEN')] });
  try {
    const leaked = await build({ ...image(), SERVER_TOKEN: 'Depot' });
    assert.notEqual(leaked.code, 0, leaked.out);
    assert.match(leaked.out, /SECRET_IN_ROW/);
  } finally {
    await rm(serverFile(), { force: true });
  }
});

test('a file the user names with FOLIWAKE_CONFIG still may not replace the one of the folder', T, async () => {
  await write(folderFile(), PROJECT);
  await write(path.join(root, 'mine.json'), PROJECT);
  try {
    const named = { FOLIWAKE_DATA_DIR: data, FOLIWAKE_CONFIG: path.join(root, 'mine.json') };
    const conflict = await build(named);
    assert.equal(conflict.code, 1);
    assert.match(conflict.out, /CONFIG_CONFLICT/);
  } finally {
    await rm(folderFile(), { force: true });
  }
});
