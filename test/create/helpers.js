// Helpers for `foliwake create` tests: a temporary working folder, an isolated
// Git configuration (its own identity, no system or user config), and runCreate
// with fake streams. A scripted "terminal" answers prompts when their question appears.
import '../isolate-ledger.js';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

export { runCreate, EXIT_CANCELLED } from '../../dist/create/index.js';
export { CreateUsageError } from '../../dist/create/options.js';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CLI = path.join(REPO, 'src/cli/foliwake.js');

export const IDENTITY = { name: 'Create Test', email: 'create-test@example.invalid' };

/** A temporary folder with its own Git configuration; `env` points git at it only. */
export async function workspace({ identity = IDENTITY } = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-create-test-')));
  const gitconfig = path.join(dir, '.gitconfig-test');
  const lines = ['[commit]', '\tgpgsign = false', '[init]', '\tdefaultBranch = trunk'];
  if (identity) lines.push('[user]', `\tname = ${identity.name}`, `\temail = ${identity.email}`);
  await writeFile(gitconfig, `${lines.join('\n')}\n`);
  const cwd = path.join(dir, 'work');
  execFileSync('mkdir', ['-p', cwd]);
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    // No identity from the environment: the configuration decides.
    FOLIWAKE_HOST_LEDGER_DIR: process.env.FOLIWAKE_HOST_LEDGER_DIR,
    NODE_NO_WARNINGS: '1',
  };
  return { dir, cwd, env, remove: () => rm(dir, { recursive: true, force: true }) };
}

export const git = (cwd, env, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Streams for a non-interactive run (no TTY) and what was written to them. */
export function plainIO(cwd, env) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (chunk) => (out += chunk));
  stderr.on('data', (chunk) => (err += chunk));
  const stdin = new PassThrough();
  stdin.on('data', () => {
    throw new Error('a non-interactive run read standard input');
  });
  return { io: { cwd, env, stdin, stdout, stderr }, out: () => out, err: () => err };
}

/**
 * Streams of a scripted terminal: `script` is a list of [question pattern, keys];
 * each keys string is typed once its question has appeared in the output.
 * `questions()` lists every prompt message that was shown.
 */
export function terminalIO(cwd, env, script) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const output = new PassThrough();
  output.isTTY = true;
  output.columns = 100;
  output.rows = 40;
  let screen = '';
  let step = 0;
  let seen = 0;
  output.on('data', (chunk) => {
    screen += chunk;
    while (step < script.length) {
      const [pattern, keys] = script[step];
      const plain = screen.slice(seen).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      if (!pattern.test(plain)) break;
      seen = screen.length;
      step += 1;
      setTimeout(() => input.write(keys), 5);
    }
  });
  const stderr = new PassThrough();
  let err = '';
  stderr.on('data', (chunk) => (err += chunk));
  return {
    io: { cwd, env, stdin: input, stdout: output, stderr, prompts: { input, output } },
    screen: () => screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''),
    err: () => err,
    answered: () => step,
  };
}

export const KEY = { enter: '\r', down: '\x1b[B', ctrlC: '\x03' };
