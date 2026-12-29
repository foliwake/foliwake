// The size and SHA-256 of a file, read in pieces with one buffer: a backup hashes a hundred thousand small files, and
// a stream for each of them would take longer than the reading.
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';

import type { ArchivedFile } from './manifest.js';

const buffer = Buffer.alloc(1024 * 1024);

export function hashFile(file: string): ArchivedFile {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    let size = 0;
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, read));
      size += read;
    }
    return { size, sha256: hash.digest('hex') };
  } finally {
    closeSync(fd);
  }
}
