// The engine's own test expectations (container-blocks §6.1): every file under test/ that the after engine
// changed, renamed or deleted relative to the before engine's commit is a difference of kind `tests` (key: the
// file at the before engine). New files are not: a new test changes no existing expectation. The after engine
// is read with its uncommitted changes; the before engine must be committed. Both must share a repository.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;

async function git(cwd, args) {
  const { stdout } = await run('git', ['-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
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

const CHANGES = { M: 'modified', D: 'deleted', R: 'renamed', T: 'modified', C: null, A: null };

/** One `git diff --name-status` line as a difference, or null for an added file. */
function differenceOf(line) {
  const [status, file] = line.split('\t');
  const change = CHANGES[status[0]];
  if (change === undefined) throw new Error(`unexpected git status line: ${line}`);
  return change === null ? null : { site: '(engine)', kind: 'tests', key: file, change };
}

/** Differences of kind `tests` between two engine checkouts. */
export async function testChanges(beforeRoot, afterRoot) {
  const sha = await committedHead(beforeRoot);
  await assertShared(afterRoot, sha);
  const listing = await git(afterRoot, ['diff', '--name-status', '-M', sha, '--', 'test']);
  return listing.split('\n').filter(Boolean).map(differenceOf).filter(Boolean);
}
