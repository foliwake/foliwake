// The one reader of a backup archive: it reads the archive once, hashes every file and, when a restore asks for it,
// writes what it reads into a private folder of its own. Nothing else unpacks an archive.
//
// An archive is a file from somewhere, and a restore may run as root. So every entry must be a folder, a file, a second
// name of an earlier file, or a relative link that stays inside, each at a place of its own. The links are made last,
// so nothing is ever written through one. The files must be the ones that the archive lists, both ways: with version 1
// the copies of the databases, with version 2 every file. The bytes are read by the reader of source archives
// (src/sources/acquisition/tar.ts), which also refuses an archive that is cut off.
import { type Hash, createHash } from 'node:crypto';
import { createReadStream, openSync, statfsSync } from 'node:fs';
import { createGunzip } from 'node:zlib';

import { AcquisitionError } from '../../sources/acquisition/errors.js';
import { type EntryHeader, type Sink, type TarLimits, parseTar } from '../../sources/acquisition/tar.js';
import {
  BACKUP_LOCK,
  DataBackupError,
  FILE_LIST,
  MANIFEST,
  SNAPSHOTS,
  SQLITE_MAGIC,
  isInside,
  isReserved,
  linkProblem,
  MAX_ENTRIES,
} from './data-files.js';
import { type Listed, type ListedFile, lineReader } from './file-list.js';
import { MAX_MANIFEST_BYTES, type Manifest, manifestOf } from './manifest.js';
import { Unpacker } from './unpacker.js';

const MANIFEST_ENTRY = `${SNAPSHOTS}/${MANIFEST}`;
const LIST_ENTRY = `${SNAPSHOTS}/${FILE_LIST}`;
/** What a file takes on the disk beside its bytes, at most: the rest of its last block, and its record. */
const PER_ENTRY_BYTES = 8 * 1024;

const LIMITS: TarLimits = {
  maxEntries: MAX_ENTRIES,
  maxPaxBytes: 1024 * 1024,
  maxTrailingBytes: 1024 * 1024,
  maxPaxKeys: 64,
  maxPathBytes: 4096,
};

type Entry =
  | { kind: 'dir' }
  | { kind: 'link'; target: string }
  /** `isShared`: it has a second name. Two names of one file have one content object. */
  | { kind: 'file'; content: ListedFile & { isDatabase: boolean; isShared: boolean } };

type Entries = Map<string, Entry>;

const damaged = (why: string): DataBackupError => new DataBackupError(`The backup is damaged: ${why}.`);
const quoted = (name: string): string => JSON.stringify(name.slice(0, 200));

/** A name as the archive has it: a folder's may end with a slash. Any other character is allowed in a file's name. */
function pathOf(name: string, maxBytes: number): { path: string } | { skip: string } {
  const place = name.replace(/\/$/, '');
  if (!isInside(place)) return { skip: `${quoted(name)} is not a place in the folder` };
  return Buffer.byteLength(place) > maxBytes ? { skip: `${quoted(name)} is too long` } : { path: place };
}

const inGigabytes = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`;

/** Refuses an archive that does not fit, before the file that would not fit is written. */
class Space {
  readonly #free: number;
  #used = 0;

  constructor(folder: string) {
    const { bavail, bsize } = statfsSync(folder);
    this.#free = bavail * bsize;
  }

  /** What the manifest announces, known before the first file of the data. */
  announce({ files, bytes }: { files: number; bytes: number }): void {
    this.#check(this.#used + bytes + files * PER_ENTRY_BYTES);
  }

  take(bytes: number): void {
    this.#used += bytes + PER_ENTRY_BYTES;
    this.#check(this.#used);
  }

  #check(needed: number): void {
    if (needed <= this.#free) return;
    const sizes = `at least ${inGigabytes(needed)} are needed, ${inGigabytes(this.#free)} are free`;
    throw new DataBackupError(`There is no room to unpack the backup beside the present data: ${sizes}.`);
  }
}

/** Everything that one reading of an archive collects. */
class Reading {
  readonly entries: Entries = new Map();
  manifest: Manifest | null = null;
  listed: Map<string, Listed> | null = null;

  constructor(
    private readonly unpacker: Unpacker | null,
    private readonly space: Space | null,
  ) {}

  async enter(header: EntryHeader): Promise<Sink | null> {
    // An engine from before this lock takes the empty file for data: it is left out.
    if (header.path === BACKUP_LOCK && header.kind === 'file' && header.size === 0) return null;
    if (isReserved(header.path.split('/')[0]!)) throw damaged(`${quoted(header.path)} has a reserved name`);
    this.space?.take(header.size);
    if (header.kind === 'file') return this.#file(header);
    if (header.kind === 'dir') {
      this.entries.set(header.path, { kind: 'dir' });
      this.unpacker?.folder(header);
    } else if (header.kind === 'hardlink') this.#secondName(header);
    else if (header.kind === 'symlink' && header.linkname !== null) {
      this.entries.set(header.path, { kind: 'link', target: header.linkname });
    } else throw damaged(`${quoted(header.path)} is a special file`);
    return null;
  }

  #secondName({ path: name, linkname }: EntryHeader): void {
    const first = linkname === null ? undefined : this.entries.get(linkname);
    if (first?.kind !== 'file') throw damaged(`${quoted(name)} is a second name of no file before it`);
    first.content.isShared = true;
    this.entries.set(name, first);
    this.unpacker?.secondName(name, linkname!);
  }

  #file(header: EntryHeader): Sink {
    const { path: name, size } = header;
    const parts = this.#partsOf(header);
    const file = this.unpacker?.file(header);
    const hash = createHash('sha256');
    let head = Buffer.alloc(0);
    return {
      write: (chunk) => {
        hash.update(chunk);
        if (head.length < SQLITE_MAGIC.length) head = Buffer.concat([head, chunk.subarray(0, SQLITE_MAGIC.length)]);
        parts?.write(chunk);
        file?.write(chunk);
      },
      end: () => {
        file?.end();
        parts?.end();
        const isDatabase = head.toString('latin1').startsWith(SQLITE_MAGIC);
        this.entries.set(name, { kind: 'file', content: { size, sha256: hexOf(hash), isDatabase, isShared: false } });
      },
      abort: () => file?.abort(),
    };
  }

  /** The two files that are about the archive itself are kept while they pass. */
  #partsOf({ path: name, size }: EntryHeader): { write(chunk: Uint8Array): void; end(): void } | null {
    if (name === LIST_ENTRY) {
      const reader = lineReader(LIMITS.maxEntries);
      return { write: (chunk) => reader.write(chunk), end: () => (this.listed = reader.end()) };
    }
    if (name !== MANIFEST_ENTRY) return null;
    if (size > MAX_MANIFEST_BYTES) throw damaged('its manifest is too large');
    const chunks: Buffer[] = [];
    return { write: (chunk) => chunks.push(Buffer.from(chunk)), end: () => this.#manifest(Buffer.concat(chunks)) };
  }

  #manifest(bytes: Buffer): void {
    this.manifest = manifestOf(bytes.toString('utf8'));
    if (this.manifest.version === 2) this.space?.announce(this.manifest.totals);
  }
}

const hexOf = (hash: Hash): string => hash.digest('hex');

/** One that cannot be opened is not called damaged. */
function openArchive(file: string): number {
  try {
    return openSync(file, 'r');
  } catch (error) {
    throw new DataBackupError(`${file} cannot be read (${(error as NodeJS.ErrnoException).code}).`);
  }
}

async function readInto(file: string, reading: Reading): Promise<void> {
  const source = createReadStream(file, { fd: openArchive(file), highWaterMark: 1024 * 1024 });
  const unzipped = createGunzip({ chunkSize: 256 * 1024 });
  source.on('error', (error) => unzipped.destroy(error));
  // The parser gives every foreign error one text of its own: the first one is kept here.
  let failure: unknown = null;
  const kept = <A extends unknown[], T>(work: (...args: A) => T) => {
    return async (...args: A): Promise<Awaited<T>> => {
      try {
        return await work(...args);
      } catch (error) {
        failure ??= error;
        throw error;
      }
    };
  };
  const enter = kept((header: EntryHeader) => reading.enter(header));
  try {
    await parseTar(
      source.pipe(unzipped),
      {
        onGlobal() {},
        pathOf,
        trackDuplicate: () => true,
        onSkipped: (why) => {
          failure ??= damaged(why);
          throw failure;
        },
        onEntry: async (header) => {
          const sink = await enter(header);
          return sink && { ...sink, write: keptSync(sink.write), end: keptSync(sink.end) };
        },
      },
      LIMITS,
    );
  } catch (error) {
    if (failure !== null) throw failure;
    throw error instanceof AcquisitionError ? damaged(error.message) : error;
  } finally {
    source.destroy();
  }

  // One file has thousands of pieces: no promise for each of them.
  function keptSync<A extends unknown[], T>(work: (...args: A) => T): (...args: A) => T {
    return (...args) => {
      try {
        return work(...args);
      } catch (error) {
        failure ??= error;
        throw error;
      }
    };
  }
}

/** Whether every folder above `name` is a folder in the archive, or is not named in it. */
function hasRealFolders(entries: Entries, name: string): boolean {
  for (let at = name.lastIndexOf('/'); at > 0; at = name.lastIndexOf('/', at - 1)) {
    const above = entries.get(name.slice(0, at));
    if (above && above.kind !== 'dir') return false;
  }
  return true;
}

/** The places of folders that are not entries of their own, but have files below them. */
function impliedFolders(entries: Entries): Set<string> {
  const implied = new Set<string>();
  for (const name of entries.keys()) {
    for (let at = name.lastIndexOf('/'); at > 0; at = name.lastIndexOf('/', at - 1)) {
      const folder = name.slice(0, at);
      if (implied.has(folder)) break;
      implied.add(folder);
    }
  }
  return implied;
}

/** Each database is a file of its own in the folder of the copies, and its place in the data folder is free. */
function checkDatabases(entries: Entries, databases: readonly string[]): void {
  const folders = impliedFolders(entries);
  const named = new Set(databases);
  for (const rel of databases) {
    if (isReserved(rel.split('/')[0]!)) throw damaged(`the database ${quoted(rel)} has a reserved name`);
    const copy = entries.get(`${SNAPSHOTS}/${rel}`);
    const isOwn = copy?.kind === 'file' && copy.content.isDatabase && !copy.content.isShared;
    const isPlaceFree = !entries.has(rel) && !folders.has(rel) && hasRealFolders(entries, rel);
    const isBelowDatabase = rel.split('/').some((_, i, steps) => i > 0 && named.has(steps.slice(0, i).join('/')));
    if (!isOwn || !isPlaceFree || isBelowDatabase) throw damaged(`${JSON.stringify(rel)} is not a database of it`);
  }
}

function checkPlaces(entries: Entries): void {
  const targets = new Map<string, string>();
  for (const [name, entry] of entries) if (entry.kind === 'link') targets.set(name, entry.target);
  for (const [name, entry] of entries) {
    if (!hasRealFolders(entries, name)) throw damaged(`${quoted(name)} lies below something that is not a folder`);
    const problem = entry.kind === 'link' ? linkProblem(name, targets) : null;
    if (problem !== null) throw damaged(`the link ${quoted(name)} ${problem}`);
  }
}

/** What the tar of macOS adds beside a file. Archives that an earlier version made there have it. */
const isMacMetadata = (name: string, entry: Entry): boolean =>
  name.slice(name.lastIndexOf('/') + 1).startsWith('._') && entry.kind === 'file' && !entry.content.isDatabase;

/** Version 1 lists the databases alone: every copy in their folder must be one of them, or it would be lost. */
function checkCopies(entries: Entries, databases: readonly string[]): void {
  const known = new Set(databases.map((rel) => `${SNAPSHOTS}/${rel}`));
  known.add(MANIFEST_ENTRY);
  for (const [name, entry] of entries) {
    if (entry.kind === 'dir' || !name.startsWith(`${SNAPSHOTS}/`)) continue;
    if (known.has(name) || isMacMetadata(name, entry)) continue;
    throw damaged(`its manifest does not name ${quoted(name)}`);
  }
}

const isSame = (entry: Entry, listed: Listed): boolean => {
  if (entry.kind === 'link') return 'target' in listed && listed.target === entry.target;
  if (entry.kind !== 'file' || 'target' in listed) return false;
  return listed.size === entry.content.size && listed.sha256 === entry.content.sha256;
};

/** The archive holds the files that its list names, no other ones, each as it was archived. */
function checkList(entries: Entries, listed: Map<string, Listed> | null, list: ListedFile): void {
  const own = entries.get(LIST_ENTRY);
  if (listed === null || !own || !isSame(own, list)) throw damaged('its list of files is missing or was changed');
  for (const [name, { kind }] of entries) {
    if (kind === 'dir' || name === MANIFEST_ENTRY || name === LIST_ENTRY) continue;
    if (!listed.has(name)) throw damaged(`it does not list ${quoted(name)}`);
  }
  for (const [name, file] of listed) {
    const entry = entries.get(name);
    if (!entry) throw damaged(`${quoted(name)} is missing`);
    if (!isSame(entry, file)) throw damaged(`${quoted(name)} is not as it was archived`);
  }
}

/** Version 2 names what lies among the copies: the databases, the settings and the included files. */
function checkNamed(manifest: Manifest, entries: Entries): void {
  if (manifest.version === 1) return checkCopies(entries, manifest.databases);
  const settings = manifest.settingsNames.map((name) => `${SNAPSHOTS}/${name}`);
  const missing = settings.find((name) => entries.get(name)?.kind !== 'file');
  if (missing) throw damaged(`${quoted(missing)} is missing`);
  const known = new Set([...settings, LIST_ENTRY, MANIFEST_ENTRY]);
  const others = new Map([...entries].filter(([name]) => !known.has(name)));
  checkCopies(others, manifest.databases);
}

/**
 * Reads the archive to its end; its manifest. With `into`, an empty private folder, the archive is unpacked there as it
 * is; when this throws, the caller removes that folder. Throws DataBackupError when it must not be restored.
 */
export async function readArchive(file: string, into: string | null = null): Promise<Manifest> {
  const unpacker = into === null ? null : new Unpacker(into);
  const reading = new Reading(unpacker, into === null ? null : new Space(into));
  await readInto(file, reading);
  const { entries, manifest, listed } = reading;
  if (manifest === null) throw new DataBackupError(`${file} is not a Foliwake data backup (no ${MANIFEST}).`);
  checkDatabases(entries, manifest.databases);
  checkPlaces(entries);
  checkNamed(manifest, entries);
  if (manifest.version === 2) checkList(entries, listed, manifest.list);
  for (const [name, entry] of entries) if (entry.kind === 'link') unpacker?.link(name, entry.target);
  unpacker?.finish();
  return manifest;
}
