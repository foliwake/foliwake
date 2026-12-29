// Reads a whole archive before a restore touches anything. An archive is a file from somewhere, and a restore may run
// as root: every entry must be a folder, a file, or a second name of an earlier file, at a place of its own below the
// folder. No step up, no absolute name, no link that leads elsewhere, no device. The databases that the manifest names
// must be databases; with a version 2 manifest, the files are the ones it lists, with their sizes and hashes.
// The bytes are read by the reader of source archives (src/sources/acquisition/tar.ts), which also refuses an archive
// that is cut off.
import { createHash } from 'node:crypto';
import { createReadStream, openSync } from 'node:fs';
import { createGunzip } from 'node:zlib';

import { AcquisitionError } from '../../sources/acquisition/errors.js';
import { type EntryHeader, type Kind, type Sink, type TarLimits, parseTar } from '../../sources/acquisition/tar.js';
import { DataBackupError, MANIFEST, SNAPSHOTS, SQLITE_MAGIC, isInside } from './data-files.js';
import { type ArchivedFile, type Manifest, manifestOf } from './manifest.js';

const MANIFEST_ENTRY = `${SNAPSHOTS}/${MANIFEST}`;
/** The manifest is held in memory; one of a million files has about 200 MiB. */
const MAX_MANIFEST_BYTES = 400 * 1024 * 1024;

/** A data folder has no agreed size: these limits stop only an archive that is no backup. */
const LIMITS: TarLimits = {
  maxEntries: 20_000_000,
  maxPaxBytes: 1024 * 1024,
  maxTrailingBytes: 1024 * 1024,
  maxPaxKeys: 64,
  maxPathBytes: 4096,
};

interface Entry {
  kind: Kind;
  linkname: string | null;
  /** Of a file only. */
  content: (ArchivedFile & { isDatabase: boolean }) | null;
}

type Entries = Map<string, Entry>;

const damaged = (why: string): DataBackupError => new DataBackupError(`The backup is damaged: ${why}.`);
const quoted = (name: string): string => JSON.stringify(name.slice(0, 200));

/** A name as the archive has it: a folder's may end with a slash. Any other character is allowed in a file's name. */
function pathOf(name: string, maxBytes: number): { path: string } | { skip: string } {
  const place = name.replace(/\/$/, '');
  if (!isInside(place)) return { skip: `${quoted(name)} is not a place in the folder` };
  return Buffer.byteLength(place) > maxBytes ? { skip: `${quoted(name)} is too long` } : { path: place };
}

/** Hashes a file's bytes, and keeps those of the manifest. */
function sinkOf({ path: name, size }: EntryHeader, entry: Entry, manifest: Buffer[]): Sink {
  const hash = createHash('sha256');
  let head = Buffer.alloc(0);
  return {
    write(chunk) {
      hash.update(chunk);
      if (head.length < SQLITE_MAGIC.length) head = Buffer.concat([head, chunk.subarray(0, SQLITE_MAGIC.length)]);
      if (name === MANIFEST_ENTRY) manifest.push(Buffer.from(chunk));
    },
    end() {
      const isDatabase = head.toString('latin1').startsWith(SQLITE_MAGIC);
      entry.content = { size, sha256: hash.digest('hex'), isDatabase };
    },
    abort() {},
  };
}

/** One that cannot be opened is not called damaged. */
function openArchive(file: string): number {
  try {
    return openSync(file, 'r');
  } catch (error) {
    throw new DataBackupError(`${file} cannot be read: ${(error as Error).message}`);
  }
}

/** Every entry of the archive, and the text of its manifest (null without one). */
async function readEntries(file: string): Promise<{ entries: Entries; manifest: string | null }> {
  const entries: Entries = new Map();
  const manifest: Buffer[] = [];
  const problems: DataBackupError[] = [];
  const source = createReadStream(file, { fd: openArchive(file) });
  const unzipped = createGunzip();
  source.on('error', (error) => unzipped.destroy(error));
  try {
    await parseTar(
      source.pipe(unzipped),
      {
        onGlobal() {},
        pathOf,
        trackDuplicate: () => true,
        onSkipped: (why) => problems.push(damaged(why)),
        onEntry(header) {
          const entry: Entry = { kind: header.kind, linkname: header.linkname, content: null };
          entries.set(header.path, entry);
          if (header.path === MANIFEST_ENTRY && header.size > MAX_MANIFEST_BYTES) {
            problems.push(damaged('its manifest is too large'));
            return null;
          }
          return sinkOf(header, entry, manifest);
        },
      },
      LIMITS,
    );
  } catch (error) {
    throw error instanceof AcquisitionError ? damaged(error.message) : error;
  } finally {
    source.destroy();
  }
  if (problems[0]) throw problems[0];
  const isThere = entries.get(MANIFEST_ENTRY)?.content != null;
  return { entries, manifest: isThere ? Buffer.concat(manifest).toString('utf8') : null };
}

/** Whether every folder above `name` is a folder in the archive, or is not named in it. */
function hasRealFolders(entries: Entries, name: string): boolean {
  const steps = name.split('/');
  for (let i = 1; i < steps.length; i++) {
    const above = entries.get(steps.slice(0, i).join('/'));
    if (above && above.kind !== 'dir') return false;
  }
  return true;
}

/** Each database is a file of its own in the staging folder, and its place in the data folder is free. */
function checkDatabases(entries: Entries, databases: readonly string[]): void {
  const secondNames = new Set(
    [...entries.values()].map(({ kind, linkname }) => (kind === 'hardlink' ? linkname : null)),
  );
  for (const rel of databases) {
    const staged = `${SNAPSHOTS}/${rel}`;
    const isSafe =
      entries.get(staged)?.content?.isDatabase === true &&
      !secondNames.has(staged) &&
      hasRealFolders(entries, staged) &&
      hasRealFolders(entries, rel) &&
      !entries.has(rel);
    if (!isSafe) throw damaged(`${JSON.stringify(rel)} is not a database of it`);
  }
}

/** Folders and files only. A second name (a hard link) must be one of a file that came before it. */
function checkKinds(entries: Entries): void {
  const files = new Set<string>();
  for (const [name, { kind, linkname }] of entries) {
    if (!hasRealFolders(entries, name)) throw damaged(`${quoted(name)} lies below something that is not a folder`);
    if (kind === 'dir') continue;
    const isFile = kind === 'file' || (kind === 'hardlink' && linkname !== null && files.has(linkname));
    if (!isFile) throw damaged(`${quoted(name)} is a link or a special file`);
    files.add(name);
  }
}

/** The file whose bytes an entry has: itself, or the one that it is a second name of. */
function contentOf(entries: Entries, name: string): Entry['content'] {
  let entry = entries.get(name);
  while (entry?.kind === 'hardlink') entry = entries.get(entry.linkname!);
  return entry?.content ?? null;
}

/** The archive holds the files that the manifest lists, no other ones, each with its size and hash. */
function checkHashes(entries: Entries, listed: Record<string, ArchivedFile>): void {
  for (const [name, { kind }] of entries) {
    if (kind === 'dir' || name === MANIFEST_ENTRY) continue;
    if (!Object.hasOwn(listed, name)) throw damaged(`its manifest does not list ${quoted(name)}`);
  }
  for (const [name, { size, sha256 }] of Object.entries(listed)) {
    const content = contentOf(entries, name);
    if (content === null) throw damaged(`${quoted(name)} is missing`);
    if (content.size !== size || content.sha256 !== sha256) throw damaged(`${quoted(name)} is not as it was archived`);
  }
}

/** Reads the archive to its end; its manifest. Throws DataBackupError when it must not be restored. */
export async function checkArchive(file: string): Promise<Manifest> {
  const { entries, manifest: text } = await readEntries(file);
  if (text === null) throw new DataBackupError(`${file} is not a Foliwake data backup (no ${MANIFEST}).`);
  const manifest = manifestOf(text);
  checkDatabases(entries, manifest.databases);
  checkKinds(entries);
  if (manifest.version === 2) checkHashes(entries, manifest.files);
  return manifest;
}
