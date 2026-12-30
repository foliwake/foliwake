// What the tests of the remote copies share: the archive of an instance, large enough for several parts, its settings
// for a bucket, and a patience that does not wait.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { backupInstance } from '../../dist/server/data-backup.js';
import { instanceFolder } from '../server/instance-folder.js';
import { KEY_ID, SECRET_KEY } from './s3-bucket.js';

const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
export const INSTANCE = 'mytest';
export const PART = 16 * 1024 * 1024;

export const folderIn = (tmp, name) => mkdtempSync(path.join(tmp, `${name}-`));

/** The archive of an instance with `random` bytes in it that do not get smaller: `{ file, data }`. */
export async function makeArchive(tmp, { size = 0, clock } = {}) {
  const { data, instance } = await instanceFolder(tmp);
  const folder = folderIn(tmp, 'archive');
  writeFileSync(path.join(folder, 'random'), randomBytes(size || 4096));
  const file = path.join(folder, 'foliwake.tar.gz');
  const include = [path.join(folder, 'random')];
  const image = { ref: 'example/foliwake:test', digest: 'sha256:0' };
  await backupInstance({
    dataDir: data,
    instanceDir: instance,
    outFile: file,
    include,
    image,
    ...(clock ? { clock } : {}),
  });
  return { file, data };
}

export const settingsText = ({ endpoint, bucket }, recipients, more = {}) => {
  const values = {
    ENDPOINT: endpoint,
    REGION: 'us-east-1',
    BUCKET: bucket,
    ACCESS_KEY_ID: KEY_ID,
    SECRET_ACCESS_KEY: SECRET_KEY,
    RECIPIENTS: recipients.join(','),
    INSTANCE,
    ...more,
  };
  const lines = Object.entries(values).filter(([, value]) => value !== null);
  return ['# where the copies go', ...lines.map(([name, value]) => `FOLIWAKE_BACKUP_${name}=${value}`), ''].join('\n');
};

export function writeSettings(tmp, text, mode = 0o600) {
  const file = path.join(folderIn(tmp, 'settings'), 'backup.env');
  writeFileSync(file, text, { mode });
  return file;
}

/** Three tries without a wait; `at`: what the clock says. */
export const hurried = (at = null, more = {}) => ({
  clock: { now: () => new Date(at ?? Date.now()), pause: async () => {} },
  pauses: [0, 0],
  ...more,
});

export const messageOf = (work) =>
  work.then(
    () => null,
    (error) => error.message,
  );

/** What a command said on stderr as one line: an error is broken into lines with a mark before each. */
export const saidBy = ({ stderr }) => stderr.replace(/[\s›]+/g, ' ');

/** The command itself, in a process of its own: `{ code, stdout, stderr }`; `onStart` gets the process. */
export function runCli(args, onStart = () => {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].on('data', (chunk) => (out[name] += chunk));
    child.once('close', (code) => resolve({ code, ...out }));
    onStart(child);
  });
}
