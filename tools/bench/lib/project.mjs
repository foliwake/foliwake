// The site's project folder on this computer, as a user has it: scaffolded by create-foliwake (the package
// `foliwake create` runs), a Git repository of its own, its code sent as a Git bundle of the last commit.
// Code revisions are deterministic: revision N appends one marked line to styles/styles.css.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const GIT_TIMEOUT_MS = 60_000;
const STYLES = 'styles/styles.css';

/**
 * Git for the project only: a controlled environment (no inherited GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE or
 * configuration variables), a fixed identity, no global or system configuration (hooks, signing).
 */
const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: process.env.LANG ?? 'C',
  GIT_AUTHOR_NAME: 'bench',
  GIT_AUTHOR_EMAIL: 'bench@example.com',
  GIT_COMMITTER_NAME: 'bench',
  GIT_COMMITTER_EMAIL: 'bench@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, env: GIT_ENV, timeout: GIT_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${command} ${args[0]} failed: ${stderr || error.message}`));
      else resolve(stdout.trim());
    });
  });
}

const git = (dir, args) => run('git', args, dir);

/** create-foliwake's command, resolved through @foliwake/cli (whose `create` runs it). */
function createFoliwakeBin() {
  const cli = createRequire(require.resolve('@foliwake/cli/package.json'));
  return path.join(path.dirname(cli.resolve('create-foliwake/package.json')), 'dist/bin.js');
}

/** Scaffolds the minimal template into `dir` and commits it in a repository of its own. */
export async function scaffoldProject(dir, site) {
  const args = [createFoliwakeBin(), dir, '--no-interactive', '--site', site, '--template', 'minimal', '--no-git'];
  await run(process.execPath, args, path.dirname(dir));
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'bench project']);
}

/** Commits code revision `rev` (idempotent: the same revision gives the same file). */
export async function commitCode(dir, rev) {
  const file = path.join(dir, STYLES);
  const base = (await readFile(file, 'utf8')).replace(/\n\/\* bench code revision \d+ \*\/\n$/, '\n');
  await writeFile(file, `${base}\n/* bench code revision ${rev} */\n`.replace(/\n\n\n/, '\n\n'));
  await git(dir, ['add', STYLES]);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', `code revision ${rev}`]);
}

/** The code as `foliwake preview` sends it: { bundle (base64 Git bundle of HEAD), commit }. */
export async function codeOf(dir) {
  const temp = await mkdtemp(path.join(path.dirname(dir), 'tmp-bundle-'));
  try {
    const file = path.join(temp, 'project.bundle');
    await git(dir, ['bundle', 'create', '--quiet', file, 'HEAD']);
    const commit = await git(dir, ['rev-parse', 'HEAD']);
    return { bundle: (await readFile(file)).toString('base64'), commit };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
