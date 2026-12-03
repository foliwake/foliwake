// Integration helpers: a disposable copy of the project's demo content and
// frontend code, served by the real local server on an ephemeral port.
import '../isolate-ledger.js';
import { execFile } from 'node:child_process';
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { startDevServer } from '../../dist/server/server.js';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const COPIED = ['content', 'components', 'scripts', 'styles'];

// Every workspace is a git repository with one commit of the demo files, so
// code is captured from a clean revision. No remote is configured.
export async function createWorkspace() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-it-'));
  for (const dir of COPIED) {
    await cp(path.join(PROJECT_ROOT, dir), path.join(cwd, dir), { recursive: true });
  }
  const git = async (...args) => (await promisify(execFile)('git', args, { cwd })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.name', 'Foliwake Test');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'commit.gpgsign', 'false');
  await appendFile(path.join(cwd, '.git/info/exclude'), 'foliwake.config.json\n.foliwake/\n'); // the tool's, not the site's code
  await git('add', '-A');
  await git('commit', '-q', '-m', 'Demo site');
  return {
    cwd,
    git,
    // Commits everything currently in the workspace; returns the full SHA.
    async commit(message) {
      await git('add', '-A');
      await git('commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    file: (relative) => path.join(cwd, relative),
    read: (relative) => readFile(path.join(cwd, relative), 'utf8'),
    write: (relative, text) => writeFile(path.join(cwd, relative), text),
    async replace(relative, from, to) {
      const text = await readFile(path.join(cwd, relative), 'utf8');
      if (!text.includes(from)) throw new Error(`"${from}" not found in ${relative}`);
      await writeFile(path.join(cwd, relative), text.replace(from, to));
    },
    remove: () => rm(cwd, { recursive: true, force: true }),
  };
}

export async function startServer(workspace) {
  const logs = [];
  const server = await startDevServer({ cwd: workspace.cwd, port: 0, log: (text) => logs.push(text) });
  const { address, port } = server.address();
  return {
    server,
    logs,
    address,
    origin: `http://${address}:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// Raw request without following redirects.
export function get(origin, pathname, init = {}) {
  return fetch(origin + pathname, { redirect: 'manual', ...init });
}
