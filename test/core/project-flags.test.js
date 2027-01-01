// `preview` and `publish` outside a folder linked to a site (src/cli/project-flags.ts): a line with a flag that only
// the project's command has is the project's, which says that the link is missing. It was answered by the engine's
// own command: "Nonexistent flag", with the flags of a command the person did not mean. No store needed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Config, settings } from '@oclif/core';
import { flagNames, projectByFlags } from '../../dist/cli/project-flags.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/foliwake.js');

describe('preview and publish with a flag of the project command, outside a linked folder', () => {
  let unlinked;
  let linked;
  let config;
  before(async () => {
    settings.enableAutoTranspile = false;
    config = await Config.load(path.resolve(path.dirname(CLI), '../..'));
    for (const id of ['preview', 'publish', 'project:preview', 'project:publish']) {
      assert.ok(config.findCommand(id), id);
    }
    unlinked = mkdtempSync(path.join(os.tmpdir(), 'foliwake-project-flags-'));
    linked = mkdtempSync(path.join(os.tmpdir(), 'foliwake-project-flags-'));
    mkdirSync(path.join(linked, '.foliwake'));
    writeFileSync(path.join(linked, '.foliwake', 'connection.json'), '{}');
  });
  after(() => {
    for (const folder of [unlinked, linked]) rmSync(folder, { recursive: true, force: true });
  });
  const route = (...argv) => projectByFlags(argv, config, unlinked);

  test('the names of the long flags before `--`', () => {
    assert.deepEqual(flagNames(['preview', '--redirects', '--page=a', 'b', '-h']), ['redirects', 'page']);
    assert.deepEqual(flagNames(['publish', '--yes', '--', '--site']), ['yes']);
    assert.deepEqual(flagNames(['preview', '--']), []);
  });

  test('a flag that only the project command has makes the line the project command', () => {
    assert.deepEqual(route('preview', '--redirects'), ['project', 'preview', '--redirects']);
    assert.deepEqual(route('publish', '--yes', '--with-code'), ['project', 'publish', '--yes', '--with-code']);
    assert.deepEqual(route('publish', '--page=home'), ['project', 'publish', '--page=home']);
    assert.equal(route('publish', 'content/a.md', '--expect=sr_1'), null);
    assert.deepEqual(route('publish', 'content/a.md', '--expect=sr_1', '--yes'), [
      'project',
      'publish',
      'content/a.md',
      '--expect=sr_1',
      '--yes',
    ]);
    assert.deepEqual(route('preview', '--redirects', '--json'), ['project', 'preview', '--redirects', '--json']);
  });

  test('help and option values do not select the engine', () => {
    const help = ['preview', '--redirects', '--help'];
    assert.deepEqual(route(...help), ['project', ...help]);
    const value = ['publish', '--yes', '--page', '--site'];
    assert.deepEqual(route(...value), ['project', ...value]);
  });

  test('a line of flags that the own command knows stays with it', () => {
    assert.equal(route('preview'), null);
    assert.equal(route('preview', '--json'), null);
    assert.equal(route('preview', '--verbose', '--sync', 'page-1'), null);
  });

  test('a line that names a configuration or a site is the own command, whatever else it has', () => {
    assert.equal(route('preview', '--site', 'a', '--redirects'), null);
    assert.equal(route('publish', '--config=x.json', '--yes'), null);
    assert.equal(route('preview', '--debug', '--redirects'), null);
  });

  test('a flag that neither command has is left to the own command, which names it', () => {
    assert.equal(route('preview', '--nonsense'), null);
    assert.equal(route('preview', '--redirects', '--nonsense'), null);
  });

  test('other commands, and a linked folder, are not touched here', () => {
    assert.equal(route('dev', '--redirects'), null);
    assert.equal(route('project', 'preview', '--redirects'), null);
    assert.equal(projectByFlags(['preview', '--redirects'], config, linked), null);
  });

  test('the real command in a folder without a link says that the link is missing, for both commands', () => {
    const env = { ...process.env, NODE_NO_WARNINGS: '1', FOLIWAKE_CONFIG_DIR: path.join(unlinked, 'settings') };
    for (const name of ['FOLIWAKE_CONFIG', 'FOLIWAKE_DEFAULT_CONFIG', 'FOLIWAKE_SERVER', 'FOLIWAKE_TOKEN']) {
      delete env[name];
    }
    const options = { cwd: unlinked, env, encoding: 'utf8', timeout: 60_000 };
    const lines = [
      [['publish', '--yes'], /This folder is not linked to a site/],
      [['preview', '--redirects'], /Link this folder to a site before refreshing redirects/],
    ];
    for (const [argv, answer] of lines) {
      for (const line of [argv, [...argv, '--json'], ['--json', ...argv]]) {
        const run = spawnSync(process.execPath, [CLI, ...line], options);
        const said = run.stdout + run.stderr;
        assert.equal(run.status, 1, said);
        assert.match(said, answer);
        assert.doesNotMatch(said, /Nonexistent flag/);
        if (line.includes('--json')) assert.match(JSON.stringify(JSON.parse(run.stdout)), answer);
      }
    }
  });
});
