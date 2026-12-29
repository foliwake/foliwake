// The size and SHA-256 of a file, read in pieces with one buffer: a backup hashes a hundred thousand small files, and
// a stream for each of them would take longer than the reading.
import { createHash } from 'node:crypto';

import type { ListedFile } from './file-list.js';
import { eachPiece } from './private-copy.js';

export function hashFile(file: string): ListedFile {
  const hash = createHash('sha256');
  let size = 0;
  eachPiece(file, (piece) => {
    hash.update(piece);
    size += piece.length;
  });
  return { size, sha256: hash.digest('hex') };
}
