// The one way to a file below the drafts folder (docs/contracts/media-catalog.md §6.3), for the listing, the observer,
// the first reading and every later one. No step from the code root down may be a link, so nothing outside the project
// is ever shown as a draft. Only a regular file is read, and never more of it than was allowed before it was opened.
// The looks are synchronous on purpose: they are short, and nothing else of this process runs between them.
import { type BigIntStats, constants, lstatSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';

/** Why a file cannot be read; `at`: the step it is about, below the code root. */
export type Obstacle = 'gone' | 'link' | 'no-file' | 'too-large' | 'changed';

export class DraftUnreachable extends Error {
  readonly why: Obstacle;
  readonly at: string;

  constructor(why: Obstacle, at: string) {
    super(`${at}: ${why}`);
    this.why = why;
    this.at = at;
  }
}

/** What stands at a path itself: a link is not followed. Null: nothing. */
export function standsAt(absolute: string): BigIntStats | null {
  try {
    return lstatSync(absolute, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** What stands at `file` below the code root; throws when a step of the way is a link, or nothing. */
export function reach(codeRoot: string, file: string): BigIntStats {
  const steps = file.split('/');
  let info: BigIntStats | null = null;
  for (const [index] of steps.entries()) {
    const at = steps.slice(0, index + 1).join('/');
    info = standsAt(path.join(codeRoot, at));
    if (info === null) throw new DraftUnreachable('gone', at);
    if (info.isSymbolicLink()) throw new DraftUnreachable('link', at);
  }
  return info!;
}

/** Another text once the file at a path is another one, or has changed. */
export const stateOf = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): string =>
  `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;

/** The bytes of an open file that has `size` of them; throws when it has more by now. */
async function readAll(handle: FileHandle, size: number, file: string): Promise<Buffer> {
  const bytes = Buffer.alloc(size + 1); // one more, to see that there is no more
  let filled = 0;
  while (filled < bytes.length) {
    const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  if (filled !== size) throw new DraftUnreachable('changed', file);
  return bytes.subarray(0, size);
}

// A pipe in the place of a file does not hold the open up.
const OPEN = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** The bytes of the regular file at `file` below the code root, at most `maxBytes`, and its state. */
export async function readBelow(codeRoot: string, file: string, maxBytes: number) {
  if (!reach(codeRoot, file).isFile()) throw new DraftUnreachable('no-file', file);
  const handle = await open(path.join(codeRoot, file), OPEN);
  try {
    const opened = await handle.stat({ bigint: true });
    // Looked at again now that it is open: what is read is the file at the end of a way without links.
    const now = reach(codeRoot, file);
    if (now.dev !== opened.dev || now.ino !== opened.ino) throw new DraftUnreachable('changed', file);
    if (!opened.isFile()) throw new DraftUnreachable('no-file', file);
    if (opened.size > maxBytes) throw new DraftUnreachable('too-large', file);
    const bytes = await readAll(handle, Number(opened.size), file);
    const after = await handle.stat({ bigint: true });
    if (stateOf(after) !== stateOf(opened)) throw new DraftUnreachable('changed', file);
    return { bytes, state: stateOf(opened) };
  } finally {
    await handle.close();
  }
}
