// A private file written whole: a temporary file of this call (0600), fsync, then rename.
// Used for generated settings (src/server/one-port/data-env.ts) and stored credentials.
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';

/** Writes `file` (0600) completely or not at all: a temporary file of this call, fsync, then rename. */
export function publishFile(file: string, text: string): void {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(temp, 0o600);
    renameSync(temp, file); // a crash leaves the old file or the new one, never half of one
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
