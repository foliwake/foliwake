// The engine's own test expectations (container-blocks §6.1), between the before engine's commit and the after
// engine's working tree (uncommitted changes included; both must share a repository). Differences, all of kind
// `tests` with `key` the file:
//   - a test file deleted, or a test deleted from a file: change `deleted` (the allowlist never allows them);
//   - a test whose source changed: change `changed`, `test` its name;
//   - a test file's code outside its tests changed: change `changed`, `test` null, `fingerprint` of the change;
//   - any other file under test/ changed (fixtures, goldens), or a test file that cannot be split into tests
//     (it does not parse, or two tests share a name): change `changed`, `fingerprint` of the whole change.
// New files and new tests in existing files are additions, not differences. A rename is a deletion and an
// addition.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { fingerprint, testBlocks } from './test-blocks.mjs';

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const TEST_SOURCE = /\.(js|mjs|cjs|ts)$/;

async function git(cwd, args, encoding = 'utf8') {
  const options = { timeout: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, encoding };
  const { stdout } = await run('git', ['-C', cwd, ...args], options);
  return stdout;
}

async function committedHead(root) {
  const dirty = await git(root, ['status', '--porcelain', '--', 'test']);
  if (dirty.trim() !== '') {
    throw new Error(`${root}: uncommitted changes under test/; the before engine is read at its commit`);
  }
  return (await git(root, ['rev-parse', 'HEAD'])).trim();
}

async function assertShared(afterRoot, sha) {
  await git(afterRoot, ['cat-file', '-e', `${sha}^{commit}`]).catch(() => {
    throw new Error(`${afterRoot} does not have the before engine's commit ${sha}: use checkouts of one repository`);
  });
}

const difference = (key, fields) => ({ site: '(engine)', kind: 'tests', key, ...fields });
const reviewed = (file, before, after) =>
  difference(file, { test: null, change: 'changed', fingerprint: fingerprint(before, after) });

/** Why a side cannot be compared test by test (the file is then compared whole), or null. */
function wholeFileReason(blocks) {
  if (blocks === null) return 'does not parse';
  if (blocks.duplicates) return `tests share a name: ${blocks.duplicates.join(', ')}`;
  return null;
}

/** The changed tests and the changed rest of one test file; the whole file when a side cannot be split. */
function testSourceDifferences(file, before, after) {
  const a = testBlocks(file, before.toString('utf8'));
  const b = testBlocks(file, after.toString('utf8'));
  const whole = wholeFileReason(a) ?? wholeFileReason(b);
  if (whole !== null) return [{ ...reviewed(file, before, after), note: whole }];
  const found = [];
  for (const [name, text] of a.tests) {
    if (!b.tests.has(name)) found.push(difference(file, { test: name, change: 'deleted' }));
    else if (b.tests.get(name) !== text) found.push(difference(file, { test: name, change: 'changed' }));
  }
  if (a.rest !== b.rest) found.push(reviewed(file, a.rest, b.rest));
  return found;
}

async function modifiedFileDifferences({ sha, afterRoot }, file) {
  const before = await git(afterRoot, ['show', `${sha}:${file}`], 'buffer');
  const after = await readFile(path.join(afterRoot, ...file.split('/')));
  if (TEST_SOURCE.test(file)) return testSourceDifferences(file, before, after);
  return [reviewed(file, before, after)];
}

/** Differences of kind `tests` between two engine checkouts. */
export async function testChanges(beforeRoot, afterRoot) {
  const sha = await committedHead(beforeRoot);
  await assertShared(afterRoot, sha);
  const listing = await git(afterRoot, ['diff', '--name-status', '--no-renames', sha, '--', 'test']);
  const found = [];
  for (const line of listing.split('\n').filter(Boolean)) {
    const [status, file] = line.split('\t');
    if (status === 'A') continue;
    if (status === 'D') found.push(difference(file, { test: null, change: 'deleted' }));
    else found.push(...(await modifiedFileDifferences({ sha, afterRoot }, file)));
  }
  return found;
}
