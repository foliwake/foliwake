// The commands that do not go through core (src/cli/DirectCommand.ts): an empty `--site` never means the only site, and
// with --json an error is the documented object on stdout, its reason also on stderr.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chooseConfig, chooseOptionalConfig, requireConfigChoice } from '../../dist/cli/config-file.js';
import { emptyNameIn } from '../../dist/cli/empty-names.js';
import { errorJson, refusalJson } from '../../dist/cli/error-json.js';
import { siteOnServer } from '../../dist/cli/site-on-server.js';
import { chooseSite, loadProjectConfig, selectSite } from '../../dist/sites/config.js';
import { StoreError } from '../../dist/store/errors.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { installPlugins, writeFixturePages } from '../sources/helpers.js';

const T = { timeout: 180_000 };
const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-direct-errors-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const entry = (id) => ({
  id,
  code: { root: './code', repository: null },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
  storage: { endpoint: 'http://127.0.0.1:9', bucket: `foliwake-test-${id}` },
  stateDir: `./state/${id}`,
  liveHosts: [`${id}.localhost`],
  previewBaseHost: `preview.${id}.localhost`,
});

function configOf(ids) {
  const dir = mkdtempSync(path.join(tmp, 'project-'));
  mkdirSync(path.join(dir, 'content'));
  const file = path.join(dir, 'foliwake.config.json');
  writeFileSync(file, JSON.stringify({ version: 1, sites: ids.map(entry) }));
  return file;
}

function run(file, ...args) {
  const env = { ...process.env, NODE_NO_WARNINGS: '1', NO_COLOR: '1' };
  const options = { encoding: 'utf8', timeout: 60_000, env };
  return spawnSync(process.execPath, [CLI, ...args, '--config', file], options);
}

/** Every command of this kind that takes a site; those that delete or publish first. */
const WITH_SITE = [
  ['source', 'gc', '--apply'],
  ['publish', 'home'],
  ['preview'],
  ['collection', 'status', '--preview'],
  ['art', 'pull', '--source', 'content'],
  ['operation', 'gc'],
  ['collection', 'check'],
  ['collection', 'diff', 'things'],
  ['collection', 'show', 'things'],
];

describe('an empty site', T, () => {
  test('is refused where a site is chosen; no site at all still means the only one', async () => {
    const project = await loadProjectConfig({ file: configOf(['docs']), env: {} });
    const { sites } = await loadProjectConfig({ file: configOf(['docs', 'blog']), env: {} });
    for (const choose of [chooseSite, selectSite, siteOnServer]) {
      for (const empty of ['', ' ', '\t']) {
        assert.throws(() => choose(project, empty), { code: 'EMPTY_NAME' });
        assert.throws(() => choose({ ...project, sites }, empty), { code: 'EMPTY_NAME' });
      }
    }
    for (const absent of [undefined, null]) assert.equal(chooseSite(project, absent).id, 'docs');
    assert.equal(siteOnServer(project, 'its-name-on-the-server').id, 'docs');
  });

  for (const words of WITH_SITE) {
    test(`foliwake ${words.join(' ')}`, () => {
      const file = configOf(['docs']);
      const { status, stdout, stderr } = run(file, ...words, '--site', '');
      assert.deepEqual([status, stdout, stderr], [2, '', '--site is empty: name the site.\n']);
      assert.deepEqual(readdirSync(path.dirname(file)).sort(), ['content', 'foliwake.config.json']);
    });
  }
});

describe('the entrance of the command line', T, () => {
  test('reads the names as the parser does', () => {
    const [site, config] = ['--site is empty: name the site.', '--config is empty: name the configuration file.'];
    const refused = [
      [['source', 'gc', '--site='], site],
      [['source', 'gc', '--site', ''], site],
      [['--site', ' ', 'source', 'gc'], site],
      [['page', 'check', '--json', '--config', '\t'], config],
      [['asset', 'add', 'a.png', '--config='], config],
      [['create', 'x', '--config='], config],
      [['site', 'create', 'x', '--site='], site],
    ];
    for (const [argv, message] of refused) assert.equal(emptyNameIn(argv), message, argv.join(' '));
    const accepted = [
      ['source', 'gc'],
      ['source', 'gc', '--site', 'docs', '--config=a=b.json'],
      ['source', 'gc', '--site'], // the parser says that the value is missing
      ['page', 'check', '--', '--site='],
      ['site', 'set', 'title', ''],
      ['create', 'x', '--site', ''],
      ['--site=', 'create'],
    ];
    for (const argv of accepted) assert.equal(emptyNameIn(argv), null, argv.join(' '));
  });

  test('with --json: the documented object, with a code of its own', () => {
    const { status, stdout, stderr } = run(configOf(['docs']), 'asset', 'usage', '--site=', '--json');
    assert.equal(status, 2);
    const message = '--site is empty: name the site.';
    assert.deepEqual(JSON.parse(stdout), {
      error: { code: 'EMPTY_NAME', message, category: 'invalid', retryable: false },
    });
    assert.equal(stderr, `${message}\n`);
  });
});

describe('an empty --config', T, () => {
  /** Runs `words` where the folder and the environment both offer a configuration. */
  function runBeside(file, ...words) {
    const env = { ...process.env, NODE_NO_WARNINGS: '1', NO_COLOR: '1', FOLIWAKE_CONFIG: file };
    const options = { cwd: path.dirname(file), encoding: 'utf8', timeout: 60_000, env };
    return spawnSync(process.execPath, [CLI, ...words], options);
  }

  test('is refused before another configuration is looked for', () => {
    const file = configOf(['docs']);
    const env = { FOLIWAKE_CONFIG: file };
    for (const absent of [undefined, null]) assert.equal(chooseConfig(absent, { env }).file, file);
    for (const empty of ['', ' ']) {
      for (const choose of [chooseConfig, chooseOptionalConfig, requireConfigChoice]) {
        assert.throws(() => choose(empty), { code: 'EMPTY_NAME', message: /--config is empty/ });
      }
    }
  });

  test('by commands of every kind', () => {
    const file = configOf(['docs']);
    for (const words of [
      ['source', 'gc', '--apply', '--site', 'docs'],
      ['publish', 'home'],
      ['account', 'link', '--email', 'you@example.com'],
      ['site', 'status'],
      ['source', 'sync', '--source', 'content'],
      ['page', 'check'],
      ['asset', 'add', 'picture.png'],
      ['asset', 'usage'],
    ]) {
      for (const empty of [['--config='], ['--config', '']]) {
        const { status, stdout, stderr } = runBeside(file, ...words, ...empty);
        const refusal = '--config is empty: name the configuration file.\n';
        assert.deepEqual([status, stdout, stderr], [2, '', refusal], words.join(' '));
      }
    }
  });
});

describe('an error with --json', T, () => {
  const inJson = (...args) => {
    const { status, stdout, stderr } = run(...args, '--json');
    return { status, error: JSON.parse(stdout).error, stderr };
  };

  test('an engine error: its code, the text of stderr, exit status 1', () => {
    for (const words of [['source', 'gc'], ['preview']]) {
      const { status, error, stderr } = inJson(configOf(['docs']), ...words, '--site', 'nobody');
      assert.equal(status, 1);
      assert.deepEqual([error.code, error.category, error.retryable], ['SITE_CONFIG_INVALID', 'invalid', false]);
      assert.equal(error.message, 'The project configuration has problems.');
      assert.match(stderr, /unknown site "nobody"/);
    }
  });

  test('no path of this computer is in it; stderr has the whole text', () => {
    const file = configOf(['docs']);
    const folder = path.dirname(file);
    const missing = path.join(folder, 'missing.json');
    const { status, error, stderr } = inJson(missing, 'preview');
    assert.equal(status, 1);
    assert.ok(!JSON.stringify(error).includes(folder), JSON.stringify(error));
    assert.ok(stderr.includes(missing), stderr);
    const refused = refusalJson(`/srv/data is not a data folder; ${folder}/x neither`, 1).error.message;
    assert.doesNotMatch(refused, /\/srv\/data/);
    assert.ok(!refused.includes(folder), refused);
  });

  test('a preview whose sync did not succeed answers with the result of that sync', async () => {
    const dir = mkdtempSync(path.join(tmp, 'sync-'));
    const plugins = await installPlugins(dir);
    const item = { nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body: 'Text.' };
    await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: 'example', items: [item] });
    const file = path.join(dir, 'foliwake.config.json');
    const settings = { file: './up/pages.json' };
    const credentials = { token: 'DOCS_TOKEN' };
    const docs = { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings, credentials };
    const storage = { endpoint: `file://${path.join(dir, 'storage')}`, bucket: 'example' };
    writeFileSync(file, JSON.stringify({ version: 1, sites: [{ ...entry('docs'), sources: [docs], storage }] }));
    const env = {
      ...process.env,
      NODE_NO_WARNINGS: '1',
      NO_COLOR: '1',
      FOLIWAKE_PLUGINS: plugins,
      DOCS_TOKEN: 'example',
    };
    const cli = (...args) => {
      const command = [CLI, ...args, '--json', '--config', file];
      return spawnSync(process.execPath, command, { cwd: dir, encoding: 'utf8', timeout: 60_000, env });
    };
    const store = openStore({ ...storage, region: 'us-east-1', accessKeyId: '', secretAccessKey: '' });
    await ensureBucket(store, { create: true });
    closeLocalStores();
    const synced = cli('source', 'sync');
    assert.equal(synced.status, 0, synced.stdout + synced.stderr);
    const page = JSON.parse(synced.stdout).result.results[0].items[0].page_id;
    rmSync(path.join(dir, 'up', 'pages.json'));
    const { status, stdout, stderr } = cli('preview', page, '--sync');
    assert.equal(status, 1, stderr);
    const result = JSON.parse(stdout);
    assert.deepEqual([result.source, result.accepted], ['docs', false]);
    assert.ok(result.code && result.message, stdout);
  });

  test('every command with --json: a wrong command line is INVALID_INPUT', () => {
    const commands = [
      ['account', 'link'],
      ['account', 'invite'],
      ['account', 'bootstrap'],
      ['index', 'verify'],
      ['index', 'build'],
      ['data', 'backup'],
      ['data', 'backup-check'],
      ['data', 'restore'],
      ['data', 'compare'],
      ['data', 'refresh-caches'],
      ['drive', 'check'],
    ];
    for (const words of commands) {
      const env = { ...process.env, NODE_NO_WARNINGS: '1', NO_COLOR: '1' };
      const args = [CLI, ...words, '--no-such-flag', '--json'];
      const { status, stdout } = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000, env });
      const { error } = JSON.parse(stdout);
      assert.deepEqual([status, error.code, error.category], [2, 'INVALID_INPUT', 'invalid'], words.join(' '));
    }
  });

  test('a wrong command line: INVALID_INPUT, exit status 2', () => {
    const file = configOf(['docs']);
    const usage = inJson(file, 'publish', 'home', '--wait-timeout', '5');
    assert.deepEqual([usage.status, usage.error.code, usage.error.category], [2, 'INVALID_INPUT', 'invalid']);
    assert.match(usage.error.message, /--wait-timeout applies with --wait/);
    for (const words of [['source', 'gc'], ['preview']]) {
      const unknown = inJson(file, ...words, '--no-such-flag');
      assert.deepEqual([unknown.status, unknown.error.code], [2, 'INVALID_INPUT']);
      assert.match(unknown.error.message, /no-such-flag/);
      assert.match(unknown.stderr, /no-such-flag/);
    }
  });

  test('without --json nothing is on stdout', () => {
    const { status, stdout, stderr } = run(configOf(['docs']), 'source', 'gc', '--site', 'nobody');
    assert.deepEqual([status, stdout], [1, '']);
    assert.match(stderr, /^Error: .*[^]*unknown site "nobody"/);
  });

  test('codes and categories: core’s; of what the command refuses itself, the code that its text begins with', async () => {
    const { error } = await errorJson(new StoreError('unavailable', 'no answer from /srv/store'));
    assert.deepEqual([error.code, error.category, error.retryable], ['STORE_UNAVAILABLE', 'unavailable', true]);
    assert.doesNotMatch(error.message, /srv/);
    assert.equal((await errorJson(new Error('what? /srv/x'))).error.code, 'INTERNAL');
    assert.equal(refusalJson('SOME_CODE: a reason', 1).error.code, 'SOME_CODE');
    assert.equal(refusalJson('a reason', 1).error.code, 'COMMAND_REFUSED');
  });
});
