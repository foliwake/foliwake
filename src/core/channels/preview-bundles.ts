// The Git bundles previews bring, kept in the site's state until their operation has read them. The stored input
// of an operation names the file, not the bytes; each operation has its own, so no other request's end deletes
// what this one has still to read.
import { createHash, randomBytes } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { bundleFile, keepBundleAs } from '../../operations/site-creation.js';
import type { OperationTable } from '../operations/table.js';

const SUFFIX = '.bundle';
const bundleDir = (stateDir: string): string => path.join(stateDir, 'preview-code');

export const previewBundle = (stateDir: string, id: string): string => bundleFile(bundleDir(stateDir), id);

/** The bundles that unfinished previews of the site still have to read. */
export function bundlesInUse(table: OperationTable, site: string): Set<string> {
  const previews = table.unfinished(site).filter((row) => row.operation.kind === 'preview');
  const ids = previews.map((row) => (row.input as { code?: { bundleId?: string } | null }).code?.bundleId);
  return new Set(ids.filter((id): id is string => id !== undefined));
}

/** Removes what a crash, a refused or a repeated request left. */
export async function reclaimBundles(stateDir: string, inUse: ReadonlySet<string>): Promise<void> {
  const folder = path.dirname(previewBundle(stateDir, 'x'));
  const stored = await readdir(folder).catch(() => [] as string[]);
  for (const name of stored) {
    if (!name.endsWith(SUFFIX) || inUse.has(name.slice(0, -SUFFIX.length))) continue;
    await rm(path.join(folder, name), { force: true });
  }
}

/** Keeps a request's bundle; with a retry key its name follows from the key and the bytes, the same every time. */
export async function keepPreviewBundle(stateDir: string, base64: string, retryKey?: string): Promise<string> {
  const bytes = Buffer.from(base64, 'base64');
  const id = retryKey
    ? createHash('sha256').update(`${retryKey}\0`).update(bytes).digest('hex')
    : randomBytes(32).toString('hex');
  await keepBundleAs(bundleDir(stateDir), id, bytes);
  return id;
}

export const dropPreviewBundle = (stateDir: string, id: string): Promise<void> =>
  rm(previewBundle(stateDir, id), { force: true });
