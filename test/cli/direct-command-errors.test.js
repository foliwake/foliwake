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
import { errorJson, refusalJson } from '../../dist/cli/error-json.js';
import { siteOnServer } from '../../dist/cli/site-on-server.js';
import { chooseSite, loadProjectConfig, selectSite } from '../../dist/sites/config.js';
import { StoreError } from '../../dist/store/errors.js';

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
  test('is refused where a site is chosen, also when there is only one; no site at all still means the only one', async () => {
    const project = await loadProjectConfig({ file: configOf(['docs']), env: {} });
    const { sites } = await loadProjectConfig({ file: configOf(['docs', 'blog']), env: {} });
    for (const choose of [chooseSite, selectSite, siteOnServer]) {
      for (const empty of ['', ' ', '\t']) {
        assert.throws(() => choose(project, empty), { code: 'SITE_ID_EMPTY' });
        assert.throws(() => choose({ ...project, sites }, empty), { code: 'SITE_ID_EMPTY' });
      }
    }
    for (const absent of [undefined, null]) assert.equal(chooseSite(project, absent).id, 'docs');
    assert.equal(siteOnServer(project, 'its-name-on-the-server').id, 'docs');
  });

  for (const words of WITH_SITE) {
    test(`foliwake ${words.join(' ')}`, () => {
      const file = configOf(['docs']);
      for (const empty of [['--site='], ['--site', '']]) {
        const { status, stdout, stderr } = run(file, ...words, ...empty, '--json');
        assert.equal(status, 1, stdout + stderr);
        const { error } = JSON.parse(stdout);
        assert.deepEqual([error.code, error.category, error.retryable], ['SITE_ID_EMPTY', 'invalid', false]);
        assert.match(stderr, /The site is empty\./);
      }
      assert.deepEqual(readdirSync(path.dirname(file)).sort(), ['content', 'foliwake.config.json']);
    });
  }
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
    for (const flag of [undefined, null]) assert.equal(chooseConfig(flag, { env: { FOLIWAKE_CONFIG: file } }).file, file);
    for (const empty of ['', ' ']) {
      for (const choose of [chooseConfig, chooseOptionalConfig, requireConfigChoice]) {
        assert.throws(() => choose(empty), { code: 'CONFIG_REQUIRED', message: /--config is empty/ });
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
    ]) {
      for (const empty of [['--config='], ['--config', '']]) {
        const { status, stdout, stderr } = runBeside(file, ...words, ...empty);
        assert.notEqual(status, 0, stdout);
        assert.match(stderr, /--config is empty/, words.join(' '));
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
      assert.match(error.message, /unknown site "nobody"/);
      assert.ok(stderr.includes(error.message), stderr);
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

  test('codes and categories: core’s where it has them, a stable code of the error, else INTERNAL', async () => {
    const codeOf = async (error) => {
      const { code, category, retryable, message } = (await errorJson(error)).error;
      return [code, category, retryable, message];
    };
    const [code, category, , message] = await codeOf(new StoreError('unavailable', 'no answer'));
    assert.deepEqual([code, category], ['STORE_UNAVAILABLE', 'unavailable']);
    assert.match(message, /Cannot reach the store/);
    const coded = Object.assign(new Error('not that one'), { code: 'ART_FOLDER_MISSING' });
    assert.deepEqual(await codeOf(coded), ['ART_FOLDER_MISSING', 'refused', false, 'not that one']);
    assert.deepEqual(await codeOf(new Error('what?')), ['INTERNAL', 'internal', false, 'what?']);
    assert.deepEqual(refusalJson('SOME_CODE: a reason', 1).error.code, 'SOME_CODE');
    assert.deepEqual(refusalJson('a reason', 1).error.code, 'COMMAND_REFUSED');
  });
});
