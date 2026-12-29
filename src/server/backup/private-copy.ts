// Copies of files with secrets: private from their first byte, never over a file that is there, and all taken away
// again when one of them fails.
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  rmdirSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

import { PRIVATE_FILE, PRIVATE_FOLDER } from './data-files.js';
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

/** Copies the bytes of `source` into the new private file `target`. */
export function copyPrivately(source: string, target: string): void {
  const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, PRIVATE_FILE);
  try {
    eachPiece(source, (piece) => {
      for (let at = 0; at < piece.length;) at += writeSync(fd, piece, at);
    });
  } finally {
    closeSync(fd);
  }
}

/** Settings are small: whether a file that is there already is the one that would be written. */
export function isSameFile(one: string, two: string): boolean {
  const [a, b] = [one, two].map((file) => statSync(file, { throwIfNoEntry: false }));
  if (!a?.isFile() || !b?.isFile() || a.size !== b.size) return false;
  return readFileSync(one).equals(readFileSync(two));
}

/** What was made so far, to take it away again. */
export class PrivateCopies {
  readonly #made: { place: string; remove: () => void }[] = [];

  constructor(private readonly root: string) {}

  #folder(folder: string): void {
    if (existsSync(folder)) return;
    this.#folder(path.dirname(folder));
    mkdirSync(folder, { mode: PRIVATE_FOLDER });
    this.#made.push({ place: folder, remove: () => rmdirSync(folder) });
    giveToOwnerOf(this.root, folder);
  }

  /** Copies `source` to `name` below the root. The same file, from a run that was stopped, may be there already. */
  add(source: string, name: string): void {
    const target = path.join(this.root, name);
    this.#folder(path.dirname(target));
    if (isSameFile(source, target)) return chmodSync(target, PRIVATE_FILE);
    this.#made.push({ place: target, remove: () => rmSync(target, { force: true }) });
    try {
      copyPrivately(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') this.#made.pop(); // not ours
      throw error;
    }
    giveToOwnerOf(this.root, target);
  }

  undo(): void {
    for (const { remove } of this.#made.reverse()) remove();
  }
}
