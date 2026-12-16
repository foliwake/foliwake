// Which configuration `foliwake index build` checks rows against in the server image. The image sets
// FOLIWAKE_DEFAULT_CONFIG to the server's own file for every command. That is nobody's choice: the configuration of
// the folder comes first, and a missing server file is no configuration. FOLIWAKE_CONFIG is always a choice.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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

const build = (env) => cli(env, ARGS);

function cli(env, args) {
  const options = { cwd: project, env: { PATH: process.env.PATH, HOME: root, ...env }, timeout: 60_000 };
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { ...options, killSignal: 'SIGKILL' }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, out: `${stdout}${stderr}` }),
    );
  });
}

const serverFile = () => path.join(data, 'foliwake.config.json');
const image = () => ({ FOLIWAKE_DATA_DIR: data, FOLIWAKE_DEFAULT_CONFIG: serverFile() });
const folderFile = () => path.join(project, 'foliwake.config.json');
const write = (file, config) => writeFile(file, JSON.stringify(config));

/** Runs `work`, then leaves both places without a configuration. */
async function withFiles(work) {
  try {
    await work();
  } finally {
    await chmod(data, 0o700);
    for (const file of [folderFile(), serverFile()]) await rm(file, { force: true });
  }
}

test('a folder without a configuration builds although the server file is not there', T, async () => {
  const built = await build(image());
  assert.equal(built.code, 0, built.out);
  assert.match(built.out, /no secret check/);
});

test('the configuration of the project folder comes before the server file', T, () =>
  withFiles(async () => {
    await write(folderFile(), PROJECT);
    const alone = await build(image());
    assert.equal(alone.code, 0, alone.out);
    assert.doesNotMatch(alone.out, /no secret check/);
    await writeFile(serverFile(), 'not a configuration: reading it would stop the build');
    const beside = await build(image());
    assert.equal(beside.code, 0, beside.out);
  }),
);

test('in a folder without one, the server file that exists still guards its credentials', T, () =>
  withFiles(async () => {
    await write(serverFile(), { version: 1, sites: [site('SERVER_TOKEN')] });
    const leaked = await build({ ...image(), SERVER_TOKEN: 'Depot' });
    assert.notEqual(leaked.code, 0, leaked.out);
    assert.match(leaked.out, /SECRET_IN_ROW/);
    const without = await build({ ...image(), FOLIWAKE_CONFIG: '', SERVER_TOKEN: 'Depot' });
    assert.equal(without.code, 0, 'an empty FOLIWAKE_CONFIG says: no configuration but the one of the folder');
  }),
);

test('a server file that is there and cannot be read stops the build; it is not "no configuration"', T, () =>
  withFiles(async () => {
    const stopped = async (reason) => {
      const refused = await build(image());
      assert.equal(refused.code, 1, refused.out);
      const said = refused.out.replace(/\s*›\s*|\s+/g, ' ');
      assert.match(said, /CONFIG_UNREADABLE/);
      assert.match(said, reason);
      assert.match(said, /set FOLIWAKE_CONFIG to an empty value/);
    };
    await symlink(path.join(root, 'gone.json'), serverFile());
    await stopped(/a link to a missing file/);
    if (process.getuid?.() === 0) return; // root may look into every folder
    await rm(serverFile());
    await write(serverFile(), PROJECT);
    await chmod(data, 0o000);
    await stopped(/EACCES/);
  }),
);

test('a file the user names with FOLIWAKE_CONFIG may not replace the one of the folder, wherever it is', T, () =>
  withFiles(async () => {
    await write(folderFile(), PROJECT);
    await write(serverFile(), { version: 1, sites: [site('SERVER_TOKEN')] });
    const conflict = await build({ ...image(), FOLIWAKE_CONFIG: serverFile(), SERVER_TOKEN: 'Depot' });
    assert.equal(conflict.code, 1);
    assert.match(conflict.out, /CONFIG_CONFLICT/);
  }),
);

test('a command that needs a configuration finds the server file by the default', T, () =>
  withFiles(async () => {
    await write(serverFile(), PROJECT);
    await write(folderFile(), { version: 1, sites: [{ ...PROJECT.sites[0], id: 'folder' }] });
    const listed = await cli(image(), ['site', 'list']);
    assert.equal(listed.code, 0, listed.out);
    assert.match(listed.out, /demo/);
    assert.doesNotMatch(listed.out, /folder/);
  }),
);
