// What `foliwake admin` reads once at start: the real path of its configuration
// and the built dashboard's files (only those its Vite manifest names).
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { isObject } from './config-file.js';

export const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

export class StartError extends Error {}

// The UI files the server may send: index.html and what the manifest names.
export async function uiFiles(dir: string): Promise<Set<string>> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(path.join(dir, '.vite/manifest.json'), 'utf8'));
  } catch {
    throw new StartError(`The dashboard is not built (${path.join(dir, '.vite/manifest.json')} is missing). Run \`pnpm build\`.`);
  }
  const files = new Set(['index.html']);
  if (isObject(manifest)) {
    for (const entry of Object.values(manifest)) {
      if (!isObject(entry)) continue;
      if (typeof entry.file === 'string') files.add(entry.file);
      for (const key of ['css', 'assets'] as const) {
        const list = entry[key];
        if (Array.isArray(list)) for (const f of list) if (typeof f === 'string') files.add(f);
      }
    }
  }
  for (const f of files) if (f.includes('..') || f.startsWith('/') || f.includes('\\')) files.delete(f);
  return files;
}

// The real path of the configuration file: a symlinked
// `--config` (or a symlinked directory) is resolved once at start, so the temp
// file, the rename and the lock all happen next to the real file and the link
// stays a link. A link to a missing file is refused.
export async function resolveConfigPath(requested: string): Promise<string> {
  let link = false;
  try {
    link = (await lstat(requested)).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    return await realpath(requested);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (link) throw new StartError(`${requested} is a symbolic link to a file that does not exist. Point --config at the real file (or create its target first).`);
  try {
    return path.join(await realpath(path.dirname(requested)), path.basename(requested));
  } catch {
    return requested; // the directory check below reports it
  }
}
