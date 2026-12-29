// Copies of files with secrets: private from their first byte, never over a file that is there, and all taken away
// again when one of them fails.
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  rmdirSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

import { type PublishOptions, publishWhole } from '../../shared/publish-file.js';
import { DataBackupError, PRIVATE_FILE, PRIVATE_FOLDER } from './data-files.js';
import { giveToOwnerOf } from './owner.js';

const buffer = Buffer.alloc(1024 * 1024);

/** Reads `file` in pieces with one buffer; `take` must be done with a piece when it returns. */
export function eachPiece(file: string, take: (piece: Uint8Array) => void): void {
  const fd = openSync(file, 'r');
  try {
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) take(buffer.subarray(0, read));
  } finally {
    closeSync(fd);
  }
}

/** Copies the bytes of `source` into the new private file `target`, completely or not at all. */
export function copyPrivately(source: string, target: string, options: PublishOptions = {}): void {
  const write = (fd: number): number => {
    let size = 0;
    eachPiece(source, (piece) => {
      for (let at = 0; at < piece.length;) at += writeSync(fd, piece, at);
      size += piece.length;
    });
    return size;
  };
  publishWhole(target, write, { ...options, isNew: true });
}

/** Settings are small: whether what is there already is the file that would be written, and no link to one. */
export function isSameFile(source: string, target: string): boolean {
  const [a, b] = [source, target].map((file) => lstatSync(file, { throwIfNoEntry: false }));
  if (!a?.isFile() || !b?.isFile() || a.size !== b.size) return false;
  return readFileSync(source).equals(readFileSync(target));
}

/** What was made so far, to take it away again. */
export class PrivateCopies {
  readonly #made: (() => void)[] = [];

  /** `root`: an operator's folder, or the place for one. Nothing below it is followed out of it through a link. */
  constructor(private readonly root: string) {}

  #folder(folder: string): void {
    if (folder === this.root) {
      if (mkdirSync(folder, { recursive: true, mode: PRIVATE_FOLDER })) this.#made.push(() => rmdirSync(folder));
      return;
    }
    this.#folder(path.dirname(folder));
    const stats = lstatSync(folder, { throwIfNoEntry: false });
    if (stats?.isDirectory()) return;
    if (stats)
      throw new DataBackupError(`${folder} exists already and is not a folder: settings are not written there.`);
    mkdirSync(folder, { mode: PRIVATE_FOLDER });
    this.#made.push(() => rmdirSync(folder));
    giveToOwnerOf(this.root, folder);
  }

  /** Copies `source` to `name` below the root. The same file, from a run that was stopped, may be there already. */
  add(source: string, name: string): void {
    const target = path.join(this.root, name);
    this.#folder(path.dirname(target));
    // Its own name, so that a run that is killed leaves at most this one file, and the next one replaces it.
    const temp = `${target}.restoring`;
    if (isSameFile(source, target)) {
      rmSync(temp, { force: true });
      return chmodSync(target, PRIVATE_FILE);
    }
    copyPrivately(source, target, { temp, prepare: () => giveToOwnerOf(this.root, temp) });
    this.#made.push(() => rmSync(target, { force: true }));
  }

  undo(): void {
    for (const remove of this.#made.reverse()) remove();
  }
}
