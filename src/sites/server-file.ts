// The server configuration file beside a site database:
// its settings (`version`, `listeners`, `cache`, `addresses`, `provisioning`,
// `siteStore`) and how it is replaced. A file change and a site change share one
// boundary, the store's write lock: the file is replaced while that lock is held
// and the store revision moves with it, and a site write commits only while the
// file is still the one it was validated against. The rename cannot be rolled
// back: if the process dies after it and before the revision commits, the file
// is new and the revision old. Nothing depends on the revision alone for the
// file: site writes compare the file's sha-256, and services watch it too.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

import type { JsonObject } from './store/types.js';

export const fileRevisionOf = (bytes: Uint8Array): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** The file now: its revision and content (synchronous: it runs inside store transactions). */
export function readServerFile(file: string): { revision: string; raw: JsonObject } {
  const bytes = readFileSync(file);
  const raw = JSON.parse(bytes.toString('utf8')) as unknown;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file}: the file must contain a JSON object`);
  return { revision: fileRevisionOf(bytes), raw: raw as JsonObject };
}

export const serverFileRevision = (file: string): string => fileRevisionOf(readFileSync(file));

/** Replaces the file with `raw` when it is still at `expectedRevision`; false otherwise (nothing written). */
export function replaceServerFile(file: string, raw: JsonObject, expectedRevision: string): boolean {
  const bytes = Buffer.from(`${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx', statSync(file).mode & 0o7777);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (serverFileRevision(file) !== expectedRevision) {
      unlinkSync(temp);
      return false;
    }
    renameSync(temp, file);
    return true;
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* already renamed or gone */
    }
    throw error;
  }
}
