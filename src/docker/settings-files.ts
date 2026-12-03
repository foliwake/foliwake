// The files of an instance on this computer: ~/.config/foliwake/docker/<name>/ (configDir(), the
// folder of the sign-ins; 0700) with compose.yaml (0644, variable names only) and .env (0600, every
// answer of `install`, secrets included). Not a project folder: no command looks at the current
// directory. In .env the CLI writes only its block (env-block.ts); the operator's lines are kept.
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { configDir } from '../shared/config-dir.js';
import { DockerUsageError } from './context.js';
import { type EnvFile, parseEnv, renderEnv } from './env-block.js';
import { ENV_KEYS } from './env-keys.js';
import { instanceNameProblem } from './instance.js';
import { printable } from './runner.js';

/**
 * The settings folder of instance `name`: one folder right in <config>/docker. Any other name is
 * refused, as every caller writes into this folder or removes it recursively.
 */
export function instanceDir(env: NodeJS.ProcessEnv, name: string): string {
  const root = path.join(configDir(env), 'docker');
  const dir = path.join(root, name);
  const problem = instanceNameProblem(name);
  if (problem || path.dirname(dir) !== root) {
    throw new DockerUsageError(problem ?? `"${printable(name)}" cannot name an instance.`);
  }
  return dir;
}

/** The .env of an instance, or null when this computer has no files for it. */
export async function readEnvFile(env: NodeJS.ProcessEnv, name: string): Promise<EnvFile | null> {
  try {
    const file = path.join(instanceDir(env, name), '.env');
    return parseEnv(await readFile(file, 'utf8'), file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Writes a file through a temporary one created with `mode`, then renamed into place. */
async function writePrivate(file: string, text: string, mode: number): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  const handle = await open(temporary, 'w', mode);
  try {
    await handle.writeFile(text);
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

/** Writes compose.yaml (0644) and .env (0600) into the instance folder (0700). */
export async function writeInstanceFiles(env: NodeJS.ProcessEnv, name: string, files: { compose: string; env: EnvFile }): Promise<string> {
  const dir = instanceDir(env, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await writePrivate(path.join(dir, '.env'), renderEnv(files.env), 0o600);
  await writeFile(path.join(dir, 'compose.yaml.tmp'), files.compose, { mode: 0o644 });
  await rename(path.join(dir, 'compose.yaml.tmp'), path.join(dir, 'compose.yaml'));
  return dir;
}

/** The two files of an instance exactly as they are, to put back when a command fails. */
export interface FilesSnapshot {
  compose: string;
  env: string;
}

/** What was there before a write: no folder at all (the write creates it), or both files exactly. */
export type PreviousFiles = { kind: 'none' } | { kind: 'files'; snapshot: FilesSnapshot };

/**
 * The instance's files as they are, to put back if the coming write fails. Refuses (nothing is
 * changed) a folder whose files are missing or unreadable: they are never guessed, replaced or
 * deleted.
 */
export async function previousFiles(env: NodeJS.ProcessEnv, name: string): Promise<PreviousFiles> {
  const dir = instanceDir(env, name);
  const exists = await lstat(dir).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
  if (!exists) return { kind: 'none' };
  const read = (file: string) =>
    readFile(path.join(dir, file), 'utf8').catch((error: NodeJS.ErrnoException) => {
      throw new DockerUsageError(
        `The settings of ${name} are incomplete: ${path.join(dir, file)} cannot be read (${error.code ?? 'error'}). ` +
        `Nothing was changed. Restore the file, or remove the instance (\`foliwake docker remove ${name}\`) ` +
        `and install it again.`,
      );
    });
  return { kind: 'files', snapshot: { compose: await read('compose.yaml'), env: await read('.env') } };
}

/** Puts back what was there: the files byte for byte, or, when this write created the folder, no folder. */
export async function undoWrite(env: NodeJS.ProcessEnv, name: string, previous: PreviousFiles): Promise<void> {
  if (previous.kind === 'files') await restoreInstanceFiles(env, name, previous.snapshot);
  else await removeInstanceFiles(env, name);
}

/** Writes a snapshot back byte for byte (.env 0600, compose.yaml 0644). */
export async function restoreInstanceFiles(env: NodeJS.ProcessEnv, name: string, snapshot: FilesSnapshot): Promise<void> {
  const dir = instanceDir(env, name);
  await writePrivate(path.join(dir, '.env'), snapshot.env, 0o600);
  await writePrivate(path.join(dir, 'compose.yaml'), snapshot.compose, 0o644);
}

export async function removeInstanceFiles(env: NodeJS.ProcessEnv, name: string): Promise<void> {
  await rm(instanceDir(env, name), { recursive: true, force: true });
}

/** `docker compose` with the instance's files; the process environment without our keys, so .env wins. */
export function composeArgs(env: NodeJS.ProcessEnv, name: string, rest: readonly string[]): string[] {
  const dir = instanceDir(env, name);
  return ['compose', '-p', name, '-f', path.join(dir, 'compose.yaml'), '--env-file', path.join(dir, '.env'), '--project-directory', dir, ...rest];
}

/** The environment of a compose call: no managed key nor COMPOSE_* project setting from the shell. */
export function composeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const managed = (ENV_KEYS as readonly string[]).includes(key) || key.startsWith('JAEGER_');
    const projectSetting = /^COMPOSE_(FILE|PROJECT_NAME|PROFILES|ENV_FILES|PATH_SEPARATOR)$/.test(key);
    if (managed || projectSetting) continue;
    result[key] = value;
  }
  return result;
}
