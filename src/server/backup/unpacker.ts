// Writes the entries of an archive below one private folder that was empty before (archive-reader.ts). Nothing here
// follows a link: no link is there until all files are, and a file is only ever made new.
import { chmodSync, closeSync, linkSync, mkdirSync, openSync, symlinkSync, utimesSync, writeSync } from 'node:fs';
import path from 'node:path';

import type { EntryHeader } from '../../sources/acquisition/tar.js';
import { DataBackupError, PRIVATE_FILE, PRIVATE_FOLDER } from './data-files.js';

const IS_TAKEN = new Set(['EEXIST', 'ENOTDIR', 'EISDIR']);

interface UnpackedFile {
  write(chunk: Uint8Array): void;
  end(): void;
  abort(): void;
}

function writeAll(fd: number, chunk: Uint8Array): void {
  for (let at = 0; at < chunk.length;) at += writeSync(fd, chunk, at);
}

export class Unpacker {
  /** Modes of folders are set at the end: one without the right to write takes no file. */
  readonly #folderModes = new Map<string, number>();
  readonly #made = new Set<string>();

  constructor(private readonly root: string) {}

  folder({ path: name, mode }: EntryHeader): void {
    this.#makeFolder(name);
    this.#folderModes.set(name, mode & 0o777);
  }

  file({ path: name, mode, mtime }: EntryHeader): UnpackedFile {
    const target = this.#newPlace(name);
    const fd = this.#atFreePlace(name, () => openSync(target, 'wx', PRIVATE_FILE));
    return {
      write: (chunk) => writeAll(fd, chunk),
      end: () => {
        closeSync(fd);
        chmodSync(target, mode & 0o777);
        utimesSync(target, mtime, mtime);
      },
      abort: () => closeSync(fd),
    };
  }

  secondName(name: string, first: string): void {
    const target = this.#newPlace(name);
    this.#atFreePlace(name, () => linkSync(path.join(this.root, first), target));
  }

  link(name: string, target: string): void {
    const place = this.#newPlace(name);
    this.#atFreePlace(name, () => symlinkSync(target, place));
  }

  finish(): void {
    const deepestFirst = [...this.#folderModes].sort(([a], [b]) => (a < b ? 1 : -1));
    for (const [name, mode] of deepestFirst) chmodSync(path.join(this.root, name), mode);
  }

  #newPlace(name: string): string {
    const above = name.lastIndexOf('/');
    if (above > 0) this.#makeFolder(name.slice(0, above));
    return path.join(this.root, name);
  }

  #makeFolder(name: string): void {
    if (this.#made.has(name)) return;
    const above = name.lastIndexOf('/');
    if (above > 0) this.#makeFolder(name.slice(0, above));
    this.#atFreePlace(name, () => mkdirSync(path.join(this.root, name), { mode: PRIVATE_FOLDER }));
    this.#made.add(name);
  }

  #atFreePlace<T>(name: string, make: () => T): T {
    try {
      return make();
    } catch (error) {
      if (!IS_TAKEN.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      throw new DataBackupError(`The backup is damaged: the place of ${JSON.stringify(name.slice(0, 200))} is taken.`);
    }
  }
}
