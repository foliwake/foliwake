// Helpers for `foliwake create` tests: a temporary working folder and an isolated
// Git configuration (its own identity, no system or user config) for the real CLI.
import '../isolate-ledger.js';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

export const git = (cwd, env, ...args) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
