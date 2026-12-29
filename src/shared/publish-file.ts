// A private file written whole: a temporary file of this call (0600), checked and synced, then put in its place. A
// crash or a full disk leaves the old file or the new one, never a part of one.
// Used for generated settings (src/server/one-port/data-env.ts), stored credentials, and the files of a restore.
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export interface PublishOptions {
  /** Refuses a file that is there already (an error with the code EEXIST) instead of replacing it. */
  isNew?: boolean;
  /** Called with the complete temporary file, before it is put in its place: its owner, for example. */
  prepare?: (temp: string) => void;
}

/** How the name of a temporary file ends: one that a killed process left is known by it. */
export const TEMPORARY = /\.\d+\.[0-9a-f]{12}\.tmp$/;

/** The new temporary name beside `file`, which fits where the name of `file` does. */
function temporaryBeside(file: string): string {
  const start = [...path.basename(file)].slice(0, 40).join('');
  return path.join(path.dirname(file), `${start}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
}

/** What a system answers that cannot sync a folder. */
const CANNOT_SYNC = new Set(['EINVAL', 'EPERM', 'EACCES', 'EISDIR', 'EBADF', 'ENOTSUP', 'EOPNOTSUPP']);

/** Puts `temp` in the place of `file` if nothing is there. Some mounted folders have no links between files. */
export function moveToNew(temp: string, file: string): void {
  try {
    linkSync(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
    if (lstatSync(file, { throwIfNoEntry: false })) {
      throw Object.assign(new Error(`${file} exists already`), { code: 'EEXIST' });
    }
    renameSync(temp, file);
    return;
  }
  rmSync(temp);
}

/** Makes the change of a folder's entries last. Not every system can sync a folder. */
function syncFolder(folder: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(folder, 'r');
    fsyncSync(fd);
  } catch (error) {
    if (!CANNOT_SYNC.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Writes `file` (0600) completely or not at all. `write` returns how many bytes the file must have. */
export function publishWhole(file: string, write: (fd: number) => number, options: PublishOptions = {}): void {
  const temp = temporaryBeside(file);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      const expected = write(fd);
      fsyncSync(fd);
      const { size } = fstatSync(fd);
      if (size !== expected) throw new Error(`${file} was not written: ${size} of ${expected} bytes reached the disk`);
    } finally {
      closeSync(fd);
    }
    chmodSync(temp, 0o600);
    options.prepare?.(temp);
    if (options.isNew) moveToNew(temp, file);
    else renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  syncFolder(path.dirname(file));
}

export function publishFile(file: string, text: string, options: PublishOptions = {}): void {
  const write = (fd: number): number => {
    writeFileSync(fd, text);
    return Buffer.byteLength(text);
  };
  publishWhole(file, write, options);
}
