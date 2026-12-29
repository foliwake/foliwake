// The list of every file in an instance's archive, one JSON line for each: a manifest with a hundred thousand files
// would be too large to read at once. The manifest holds the hash of the list, the list the hashes of the files.
import { DataBackupError, isInside } from './data-files.js';

export interface ListedFile {
  size: number;
  sha256: string;
}

/** A file, or a link and where it leads. */
export type Listed = ListedFile | { target: string };

export const listLine = (name: string, listed: Listed): string => `${JSON.stringify({ name, ...listed })}\n`;

const MAX_LINE_BYTES = 32 * 1024;
const NEWLINE = 0x0a;

const damaged = (): DataBackupError => new DataBackupError('The backup is damaged: its list of files is unreadable.');

function listedOf(line: string): [string, Listed] {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw damaged();
  }
  const { name, size, sha256, target } = value ?? {};
  if (!isInside(name)) throw damaged();
  if (typeof target === 'string') return [name, { target }];
  if (!Number.isSafeInteger(size) || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw damaged();
  return [name, { size: size as number, sha256 }];
}

/** Reads the list from its pieces, line by line. */
export function lineReader(maxLines: number): { write(chunk: Uint8Array): void; end(): Map<string, Listed> } {
  const listed = new Map<string, Listed>();
  let rest = Buffer.alloc(0);
  const take = (line: Buffer): void => {
    const [name, file] = listedOf(line.toString('utf8'));
    if (listed.has(name) || listed.size >= maxLines) throw damaged();
    listed.set(name, file);
  };
  return {
    write(chunk) {
      const bytes = Buffer.concat([rest, chunk]);
      let start = 0;
      for (let at = bytes.indexOf(NEWLINE); at !== -1; at = bytes.indexOf(NEWLINE, start)) {
        take(bytes.subarray(start, at));
        start = at + 1;
      }
      rest = Buffer.from(bytes.subarray(start));
      if (rest.length > MAX_LINE_BYTES) throw damaged();
    },
    end() {
      if (rest.length > 0) throw damaged();
      return listed;
    },
  };
}
