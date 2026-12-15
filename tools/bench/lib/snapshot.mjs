// Whole-installation snapshots, taken with the service stopped: the data volume (the store and every database:
// operations, state, accounts, settings) as one tar made by a throwaway container of the pinned image, and the
// project folder beside it. A restore empties the volume and unpacks the tar; the walker reads the chain.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { dataVolumeOf } from './compose.mjs';
import { docker } from './docker.mjs';

const WALKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'walk-in-image.mjs');
const TAR_TIMEOUT_MS = 30 * 60_000;

/** A throwaway container of the pinned image on the run's data volume. */
function inImage(run, { root = false, readOnly = false, mounts = [], entrypoint, args }) {
  const volume = `${dataVolumeOf(run)}:/data${readOnly ? ':ro' : ''}`;
  const user = root ? ['--user', 'root'] : [];
  const binds = mounts.flatMap((mount) => ['-v', mount]);
  const label = ['--label', `dev.foliwake.bench.run=${run.id}`];
  const command = ['run', '--rm', ...label, ...user, '--network', 'none', '-v', volume, ...binds];
  return docker([...command, '--entrypoint', entrypoint, run.image.id, ...args], { timeoutMs: TAR_TIMEOUT_MS });
}

export async function sha256Of(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function hostTar(args) {
  return new Promise((resolve, reject) => {
    execFile('tar', args, { timeout: TAR_TIMEOUT_MS }, (error, _out, stderr) => {
      if (error) reject(new Error(`tar failed: ${stderr || error.message}`));
      else resolve();
    });
  });
}

/** Writes data.tar (the volume) and project.tar (the project folder) into `dir`: their sizes and checksums. */
export async function takeSnapshot(run, dir) {
  const args = ['-C', '/data', '-cf', '/out/data.tar', '.'];
  await inImage(run, { root: true, readOnly: true, mounts: [`${dir}:/out`], entrypoint: 'tar', args });
  await hostTar(['-C', run.dir, '-cf', path.join(dir, 'project.tar'), 'project']);
  const data = path.join(dir, 'data.tar');
  const project = path.join(dir, 'project.tar');
  return {
    data: { bytes: (await stat(data)).size, sha256: await sha256Of(data) },
    project: { bytes: (await stat(project)).size, sha256: await sha256Of(project) },
  };
}

/** Refuses a snapshot whose files no longer match their recorded checksums. */
export async function verifyChecksums(dir, files) {
  for (const name of ['data', 'project']) {
    const actual = await sha256Of(path.join(dir, `${name}.tar`));
    if (actual !== files[name].sha256) throw new Error(`${dir}/${name}.tar does not match its checksum`);
  }
}

/** Empties the data volume and unpacks the snapshot into it; replaces the project folder. */
export async function restoreSnapshot(run, dir) {
  const script = 'find /data -mindepth 1 -delete && tar -C /data -xpf /in/data.tar';
  await inImage(run, { root: true, mounts: [`${dir}:/in:ro`], entrypoint: 'sh', args: ['-c', script] });
  await rm(path.join(run.dir, 'project'), { recursive: true, force: true });
  await hostTar(['-C', run.dir, '-xf', path.join(dir, 'project.tar')]);
}

/** The chain as the image's own readers see it (walk-in-image.mjs), with the service stopped. */
export async function walkStore(run, site) {
  const mounts = [`${WALKER}:/app/bench-walk.mjs:ro`];
  const text = await inImage(run, { mounts, entrypoint: 'node', args: ['/app/bench-walk.mjs', site] });
  return JSON.parse(text.trim().split('\n').at(-1));
}
