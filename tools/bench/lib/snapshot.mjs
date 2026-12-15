// Whole-installation snapshots, taken with the service stopped: the data volume (the store and every database:
// operations, state, accounts, settings, generated secrets) as one tar made by a throwaway container of the
// pinned image, and the project folder beside it; both readable by the owner only. A snapshot is verified by
// walking the ARCHIVE (unpacked into a temporary labelled volume), and a restore by walking the restored volume.
// Every step that writes a volume first verifies that the run owns it.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { docker, inspect } from './docker.mjs';
import { RUN_LABEL, assertOwned, dataVolumeOf, projectOf } from './ownership.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WALKER = path.join(HERE, 'walk-in-image.mjs');
const WRITERS = path.join(HERE, 'stored-writers.mjs');
const TAR_TIMEOUT_MS = 30 * 60_000;
const verifyVolumeOf = (run) => `${projectOf(run.id)}_verify`;

/** A throwaway container of the pinned image on `volume` (the run's data volume by default). */
function inImage(run, { volume = dataVolumeOf(run), root = false, readOnly = false, mounts = [], entrypoint, args }) {
  const data = `${volume}:/data${readOnly ? ':ro' : ''}`;
  const user = root ? ['--user', 'root'] : [];
  const binds = mounts.flatMap((mount) => ['-v', mount]);
  const label = ['--label', `${RUN_LABEL}=${run.id}`];
  const command = ['run', '--rm', ...label, ...user, '--network', 'none', '-v', data, ...binds];
  return docker([...command, '--entrypoint', entrypoint, run.image.id, ...args], { timeoutMs: TAR_TIMEOUT_MS });
}

export async function sha256Of(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function hostTar(args) {
  return new Promise((resolve, reject) => {
    execFile('tar', args, { timeout: TAR_TIMEOUT_MS, env: { PATH: '/usr/bin:/bin' } }, (error, _out, stderr) => {
      if (error) reject(new Error(`tar failed: ${stderr || error.message}`));
      else resolve();
    });
  });
}

async function fileFacts(file) {
  await chmod(file, 0o600);
  return { bytes: (await stat(file)).size, sha256: await sha256Of(file) };
}

/** Writes data.tar (the volume) and project.tar (the project folder) into `dir`: their sizes and checksums. */
export async function takeSnapshot(run, dir) {
  await assertOwned(run, 'to snapshot the data volume');
  const args = ['-C', '/data', '-cf', '/out/data.tar', '.'];
  await inImage(run, { root: true, readOnly: true, mounts: [`${dir}:/out`], entrypoint: 'tar', args });
  await hostTar(['-C', run.dir, '-cf', path.join(dir, 'project.tar'), 'project']);
  return {
    data: await fileFacts(path.join(dir, 'data.tar')),
    project: await fileFacts(path.join(dir, 'project.tar')),
  };
}

/** Refuses a snapshot whose files no longer match their recorded checksums. */
export async function verifyChecksums(dir, files) {
  for (const name of ['data', 'project']) {
    const actual = await sha256Of(path.join(dir, `${name}.tar`));
    if (actual !== files[name].sha256) throw new Error(`${dir}/${name}.tar does not match its checksum`);
  }
}

const UNPACK = 'find /data -mindepth 1 -delete && tar -C /data -xpf /in/data.tar';

/** Empties the run's data volume and unpacks the snapshot into it; replaces the project folder. */
export async function restoreSnapshot(run, dir) {
  await assertOwned(run, 'to restore into the data volume');
  await inImage(run, { root: true, mounts: [`${dir}:/in:ro`], entrypoint: 'sh', args: ['-c', UNPACK] });
  await rm(path.join(run.dir, 'project'), { recursive: true, force: true });
  await hostTar(['-C', run.dir, '-xf', path.join(dir, 'project.tar')]);
}

/** The chain as the image's own readers see it (walk-in-image.mjs) on `volume`, with the service stopped. */
export async function walkStore(run, site, volume = dataVolumeOf(run)) {
  const mounts = [`${WALKER}:/app/bench-walk.mjs:ro`, `${WRITERS}:/app/bench-writers.mjs:ro`];
  const text = await inImage(run, { volume, mounts, entrypoint: 'node', args: ['/app/bench-walk.mjs', site] });
  return JSON.parse(text.trim().split('\n').at(-1));
}

/** Refuses a verification volume that exists but is not this run's. */
async function freshVerifyVolume(run) {
  const name = verifyVolumeOf(run);
  const existing = await inspect('volume', name);
  if (existing && existing.Labels?.[RUN_LABEL] !== run.id)
    throw new Error(`refusing: volume ${name} is not this run's`);
  if (existing) await docker(['volume', 'rm', name]);
  await docker(['volume', 'create', '--label', `${RUN_LABEL}=${run.id}`, name]);
  return name;
}

/** The walk of the archive itself: unpacked into a temporary labelled volume, walked, removed. */
export async function walkArchive(run, dir, site) {
  const volume = await freshVerifyVolume(run);
  try {
    await inImage(run, { volume, root: true, mounts: [`${dir}:/in:ro`], entrypoint: 'sh', args: ['-c', UNPACK] });
    return await walkStore(run, site, volume);
  } finally {
    await docker(['volume', 'rm', volume]).catch(() => {});
  }
}
