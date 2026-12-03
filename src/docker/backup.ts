// `docker backup` and `docker restore`: the data volume of an instance as one .tar.gz on this computer
// (src/server/data-backup.ts does the work, inside a helper container of the instance's own image with the
// volume mounted). The helper has no network and no labels of the instance; it is removed afterwards.
// A backup may run while the server runs (its databases are copied consistently); a restore refuses
// while the server runs. Archives hold the server's secrets: they are written 0600.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { askerOf } from './asker.js';
import { type DockerContext, DockerFailure, DockerUsageError } from './context.js';
import { type Instance, containerOf, dataVolume } from './instance.js';
import { failureText } from './runner.js';
import { instanceDir, readEnvFile } from './settings-files.js';

const IN_HELPER = '/tmp/foliwake-backup.tar.gz';

/** The image the helper runs: the server's, else the one of the instance's settings. */
async function helperImage(ctx: DockerContext, instance: Instance): Promise<string> {
  const server = containerOf(instance, 'server');
  if (server) return server.imageId;
  const image = (await readEnvFile(ctx.env, instance.name))?.values.FOLIWAKE_IMAGE;
  if (!image) throw new DockerUsageError(`${instance.name} has no server container and no image in its settings.`);
  return image;
}

interface HelperOptions {
  user?: string;
  /** The image to run (default: helperImage). */
  image?: string;
}

/** `docker create` of a helper on the data volume running `foliwake <args>`; its name. */
async function createHelper(ctx: DockerContext, instance: Instance, args: readonly string[], helper: HelperOptions) {
  const { user, image = await helperImage(ctx, instance) } = helper;
  const name = `${instance.name}-data-${randomBytes(4).toString('hex')}`;
  const volume = `${dataVolume(instance.name)}:/data`;
  const options = ['--name', name, '--network', 'none', '-v', volume, ...(user ? ['--user', user] : [])];
  const created = await ctx.docker.run(['create', ...options, image, ...args]);
  if (created.code !== 0) throw new DockerFailure(`The helper container could not be made: ${failureText(created)}`);
  return name;
}

async function runHelper(ctx: DockerContext, name: string, what: string): Promise<void> {
  const ran = await ctx.docker.run(['start', '-a', name]);
  if (ran.code !== 0) throw new DockerFailure(`The ${what} failed: ${failureText(ran)}`);
}

const removeHelper = async (ctx: DockerContext, name: string) => void (await ctx.docker.run(['rm', '-f', name]));

/** `<instance folder>/backups/<UTC time>.tar.gz` on this computer. */
export function defaultBackupFile(env: NodeJS.ProcessEnv, name: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return path.join(instanceDir(env, name), 'backups', `${name}-${stamp}.tar.gz`);
}

/**
 * Writes the backup of the instance's data volume to `out` (default: defaultBackupFile); the file. `image`
 * runs the backup (default: the server's): `docker update` passes the image it switches to, so a fix of
 * the backup itself takes effect before the switch.
 */
export async function backupInstance(
  ctx: DockerContext,
  instance: Instance,
  out?: string,
  image?: string,
): Promise<string> {
  const file = path.resolve(out ?? defaultBackupFile(ctx.env, instance.name));
  if (existsSync(file)) throw new DockerUsageError(`${file} exists already; choose another --out.`);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const args = ['data', 'backup', '--data', '/data', '--out', IN_HELPER];
  const helper = await createHelper(ctx, instance, args, { image });
  try {
    await runHelper(ctx, helper, 'backup');
    const copied = await ctx.docker.run(['cp', `${helper}:${IN_HELPER}`, file]);
    if (copied.code !== 0) throw new DockerFailure(`The backup could not be copied out: ${failureText(copied)}`);
    chmodSync(file, 0o600);
    return file;
  } finally {
    await removeHelper(ctx, helper);
  }
}

/** `docker backup [name] [--out FILE]`. */
export async function runBackup(ctx: DockerContext, instance: Instance, out?: string): Promise<number> {
  const file = await backupInstance(ctx, instance, out);
  ctx.out(`Backed up the data of ${instance.name} to ${file} (private: it holds the server's secrets).`);
  ctx.out(`Restore it with \`foliwake docker restore ${instance.name} --from ${file}\` (the instance stopped).`);
  return 0;
}

export interface RestoreRequest {
  from: string;
  /** Delete the volume's current data first (confirmed by the caller). */
  replace: boolean;
}

/** `docker restore [name] --from FILE [--replace]`: the server must be stopped. */
export async function runRestore(ctx: DockerContext, instance: Instance, request: RestoreRequest): Promise<number> {
  const file = path.resolve(request.from);
  if (!existsSync(file)) throw new DockerUsageError(`${file} does not exist.`);
  const running = instance.containers.filter((container) => container.state === 'running');
  if (running.length > 0) {
    throw new DockerUsageError(
      `${instance.name} is running: stop it first (\`foliwake docker stop ${instance.name}\`).`,
    );
  }
  const args = ['data', 'restore', '--data', '/data', '--from', IN_HELPER, ...(request.replace ? ['--replace'] : [])];
  // As root: the archive's files get back their owner (the image's user); the helper has no network.
  const helper = await createHelper(ctx, instance, args, { user: '0' });
  try {
    const copied = await ctx.docker.run(['cp', file, `${helper}:${IN_HELPER}`]);
    if (copied.code !== 0) throw new DockerFailure(`The backup could not be copied in: ${failureText(copied)}`);
    await runHelper(ctx, helper, 'restore');
  } finally {
    await removeHelper(ctx, helper);
  }
  ctx.out(
    `Restored ${file} into the data of ${instance.name}. Start it with \`foliwake docker start ${instance.name}\`.`,
  );
  return 0;
}

/** --replace deletes the volume's data: the name typed in a terminal, --yes without one; false: cancelled. */
export async function confirmReplace(ctx: DockerContext, name: string, yes: boolean): Promise<boolean> {
  if (!ctx.interactive) {
    if (!yes) throw new DockerUsageError('Without a terminal, `restore --replace` needs --yes.');
    return true;
  }
  const typed = await askerOf(ctx).text(`Type ${name} to delete its current data and restore the backup`);
  if (typed === name) return true;
  ctx.err('The name did not match; nothing was changed.');
  return false;
}
