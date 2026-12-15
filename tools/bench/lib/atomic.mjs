// Small files published atomically: written beside under a temporary name, flushed, then renamed over the
// old one, so a kill at any moment leaves either the old or the new content, never a torn file.
import { closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { readFile, rename } from 'node:fs/promises';

/** Writes `text` to `file` atomically (mode 0600). */
export async function writeTextAtomic(file, text) {
  const temp = `${file}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  await rename(temp, file);
}

/** Writes `value` as JSON to `file` atomically (mode 0600). */
export const writeJsonAtomic = (file, value) => writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

/** The JSON in `file`; `fallback` when it is missing or malformed (a torn write of an older version). */
export async function readJsonOr(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}
