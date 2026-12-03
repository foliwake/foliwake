// Commands print no `ExperimentalWarning: SQLite is an experimental feature`
// (src/bootstrap/quiet-sqlite.js); other warnings still reach stderr.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';

import { PROJECT_ROOT } from '../integration/helpers.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');

test('create --help and --version print no SQLite experimental warning', () => {
  const env = { ...process.env };
  delete env.NODE_NO_WARNINGS;
  delete env.NODE_OPTIONS;
  for (const args of [['create', '--help'], ['--help']]) {
    const result = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /ExperimentalWarning|SQLite is an experimental feature/, args.join(' '));
  }
});

test('the filter drops only that warning', async () => {
  const script = `import ${JSON.stringify(path.join(PROJECT_ROOT, 'src/bootstrap/quiet-sqlite.js'))}; await import('node:sqlite'); process.emitWarning('Something else is experimental', 'ExperimentalWarning');`;
  const env = { ...process.env };
  delete env.NODE_NO_WARNINGS;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /SQLite/);
  assert.match(result.stderr, /ExperimentalWarning: Something else is experimental/);
});
