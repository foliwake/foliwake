// The standard connectors are available by default (AC4 update): in a checkout, without FOLIWAKE_PLUGINS, the engine's default
// foliwake.plugins.json selects Drupal, Google Docs and Git Markdown, shipped
// as workspace packages, next to the bundled local-markdown, with no problem.
// AC4 (test/acceptance/phase-5d.test.js) tests unavailable connectors with an
// explicitly empty registry instead.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { SHIPPED_CONNECTORS, loadRegistry } from '../../dist/sources/registry.js';
import { REPO } from './helpers.js';

const STANDARD = ['local-markdown', 'drupal', 'git-markdown', 'google-docs', 'google-drive-markdown'];

// The process environment without a registry choice: the default applies.
function defaultEnv() {
  const env = { ...process.env, NODE_NO_WARNINGS: '1' };
  for (const name of Object.keys(env)) if (/^FOLIWAKE_PLUGINS$/.test(name)) delete env[name];
  return env;
}

test('default registry: every standard connector is installed, shipped with the engine, with zero problems', async () => {
  const registry = await loadRegistry({ env: {} });
  assert.deepEqual(registry.problems, []);
  assert.equal(registry.file, path.join(REPO, 'foliwake.plugins.json'));
  assert.deepEqual([...registry.plugins.keys()], STANDARD);
  assert.deepEqual(Object.keys(SHIPPED_CONNECTORS), ['drupal', 'git-markdown', 'google-docs', 'google-drive-markdown']);
  for (const id of STANDARD) {
    const plugin = registry.get(id);
    assert.equal(registry.unavailableReason(id), null, id);
    assert.equal(plugin.origin, id === 'local-markdown' ? 'bundled' : 'shipped', id);
    assert.equal(plugin.bundled, id === 'local-markdown', id);
    assert.equal(registry.stateOf(id), 'installed', id);
  }
  // No shipped connector is opt-in any more (Google Drive is on by default).
  assert.deepEqual(registry.disabled, []);
  assert.deepEqual(registry.unavailable, []);
});

test('CLI `plugins --json` without FOLIWAKE_PLUGINS (any working directory): the four standard plugins, none planned, exit 0', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(REPO, 'src/cli/foliwake.js'), 'source', 'plugins', '--json'], { cwd: os.tmpdir(), env: defaultEnv() });
  const report = JSON.parse(stdout);
  assert.equal(report.registryFile, true);
  assert.doesNotMatch(stdout, new RegExp(REPO));
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.plugins.map((p) => [p.id, p.status, p.origin]), [
    ['local-markdown', 'installed', 'bundled'],
    ['drupal', 'installed', 'shipped'],
    ['git-markdown', 'installed', 'shipped'],
    ['google-docs', 'installed', 'shipped'],
    ['google-drive-markdown', 'installed', 'shipped'],
  ]);
  for (const id of STANDARD) assert.ok(!report.planned.some((p) => p.id === id), `${id} is not planned`);
  assert.deepEqual(report.unavailable, []);
  assert.deepEqual(report.disabled, [], 'the default file selects every shipped connector');
});
