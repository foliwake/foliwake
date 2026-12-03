// Disk accounting of a source job (budgets): the bytes a job's scanDir and
// scratchDir use (`limits.maxDiskBytes`) and the free space of the state file
// system (the free-space floor, FOLIWAKE_SOURCE_MIN_FREE_BYTES).
import { lstat, readdir, statfs } from 'node:fs/promises';
import path from 'node:path';

import { type Env, setting } from '@foliwake/release-formats/brand';

/** Free-space floor of the state file system (operator: FOLIWAKE_SOURCE_MIN_FREE_BYTES). */
export const DEFAULT_MIN_FREE_BYTES = 1024 * 1024 * 1024;

/** The free-space floor of a job: its option, else FOLIWAKE_SOURCE_MIN_FREE_BYTES, else the default. */
export function minFreeBytes(options: { minFreeBytes?: number | undefined; env?: Env | undefined }): number {
  if (options.minFreeBytes !== undefined) return options.minFreeBytes;
  const raw = Number(setting('SOURCE_MIN_FREE_BYTES', options.env ?? process.env));
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : DEFAULT_MIN_FREE_BYTES;
}

/** Bytes allocated under `dir` (files counted by allocated blocks; links not followed). */
export async function diskUsage(dir: string): Promise<number> {
  let total = 0;
  const walk = async (at: string): Promise<void> => {
    let entries: string[];
    try {
      entries = await readdir(at);
    } catch {
      return;
    }
    for (const name of entries) {
      const file = path.join(at, name);
      const info = await lstat(file).catch(() => null);
      if (!info) continue;
      total += info.blocks !== undefined && info.blocks > 0 ? info.blocks * 512 : info.size;
      if (info.isDirectory()) await walk(file);
    }
  };
  await walk(dir);
  return total;
}

/** Free bytes for an unprivileged user on the file system of `dir`. */
export async function freeBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}
