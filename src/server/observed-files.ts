// The files a build reads, as one key that is equal while none of them changed: their names, and the identity, size
// and times of each. The change time is among them, so an edit that keeps size and modification time is seen too. No
// file is read. The calls are synchronous on purpose: for a few thousand files they take some milliseconds, several
// times less than through the thread pool.
import { createHash, type Hash } from 'node:crypto';
import { type Dirent, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import type { ObservedInputs } from './kept-build.js';

/** Two changes this close together may carry the same time on some file systems. */
export const SETTLED_AFTER_MS = 50;

export interface ObservedTree {
  root: string;
  /** Whether links to folders are followed; false for a tree whose reader does not follow them. */
  followLinks: boolean;
}

export interface FilesToObserve {
  trees: readonly ObservedTree[];
  /** Single files; one that is not there counts as absent. */
  files: readonly string[];
  /** Names passed over in every tree. */
  ignoredNames: ReadonlySet<string>;
  /** Absolute paths passed over. */
  ignoredPaths: ReadonlySet<string>;
}

interface Observation {
  hash: Hash;
  newestChangeMs: number;
  isIgnored: (name: string, absolute: string) => boolean;
  /** The folders walked, by device and inode: a link back to one of them ends there. */
  walked: Set<string>;
}

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'error';

/** Adds one file, or what stands in its place, to the key. */
function observeFile(seen: Observation, file: string): ReturnType<typeof statOf> {
  const info = statOf(file);
  if (typeof info === 'string') {
    seen.hash.update(`${file}\0${info}\n`);
    return info;
  }
  // A link to a folder counts as the folder it names; its own entries are not this file's content.
  if (info.isDirectory()) {
    seen.hash.update(`${file}\0folder ${info.dev}:${info.ino}\n`);
    return info;
  }
  seen.hash.update(`${file}\0${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}\n`);
  seen.newestChangeMs = Math.max(seen.newestChangeMs, Number(info.ctimeMs));
  return info;
}

function statOf(file: string) {
  try {
    return statSync(file, { bigint: true });
  } catch (error) {
    return errorCode(error); // a link to nothing, no permission, gone since it was listed
  }
}

function entriesOf(folder: string): Dirent[] | string {
  try {
    const entries = readdirSync(folder, { withFileTypes: true });
    return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch (error) {
    return errorCode(error);
  }
}

/** Whether a folder is walked now; false for one that was. */
function isFirstVisit(seen: Observation, folder: string): boolean {
  const info = statOf(folder);
  if (typeof info === 'string') return true; // its listing says why
  const identity = `${info.dev}:${info.ino}`;
  if (seen.walked.has(identity)) return false;
  seen.walked.add(identity);
  return true;
}

function observeFolder(seen: Observation, folder: string, followLinks: boolean): void {
  if (followLinks && !isFirstVisit(seen, folder)) return;
  const entries = entriesOf(folder);
  seen.hash.update(`${folder}/\0${typeof entries === 'string' ? entries : ''}\n`);
  if (typeof entries === 'string') return;
  for (const entry of entries) {
    const child = path.join(folder, entry.name);
    if (seen.isIgnored(entry.name, child)) continue;
    if (entry.isDirectory()) {
      observeFolder(seen, child, followLinks);
      continue;
    }
    const info = observeFile(seen, child);
    if (followLinks && typeof info !== 'string' && info.isDirectory()) observeFolder(seen, child, followLinks);
  }
}

export function observeFiles({ trees, files, ignoredNames, ignoredPaths }: FilesToObserve): ObservedInputs {
  const hash = createHash('sha256');
  const isIgnored = (name: string, absolute: string) => ignoredNames.has(name) || ignoredPaths.has(absolute);
  const seen: Observation = { hash, newestChangeMs: 0, isIgnored, walked: new Set() };
  const startedAt = Date.now();
  for (const tree of trees) {
    seen.walked.clear();
    observeFolder(seen, tree.root, tree.followLinks);
  }
  for (const file of files) observeFile(seen, file);
  return { key: hash.digest('hex'), settled: seen.newestChangeMs < startedAt - SETTLED_AFTER_MS };
}
