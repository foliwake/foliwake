// The one way to a file below the drafts folder (docs/contracts/media-catalog.md §6.3), for the listing, the observer,
// the first reading and every later one. No step from the folder down may be a link, nor one that the folder itself
// guards (drafts-folder.ts), so nothing outside of it is ever shown as a draft. Only a regular file is read, and never
// more of it than was allowed before it was opened.
// The looks are synchronous on purpose: they are short, and nothing else of this process runs between them.
import { type BigIntStats, constants, lstatSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';

import type { DraftStep, DraftsFolder } from './drafts-folder.js';

/** Why a file cannot be read; `at`: the step it is about, as messages name it. */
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

/** The path of `file` below the drafts folder; '' for the folder itself. */
export const belowDrafts = (drafts: DraftStep, file: string): string => file.slice(drafts.shown.length + 1);

/** Where `file`, named as messages name it, is on this computer. */
export const placeOf = (drafts: DraftStep, file: string): string =>
  path.join(drafts.path, ...belowDrafts(drafts, file).split('/'));

/** The steps to `file` that may be no link, `file` last. */
function wayTo(drafts: DraftsFolder, file: string): DraftStep[] {
  const steps = belowDrafts(drafts, file).split('/').filter(Boolean);
  const down = steps.map((_, index): DraftStep => {
    const shown = [drafts.shown, ...steps.slice(0, index + 1)].join('/');
    return { path: placeOf(drafts, shown), shown };
  });
  return [...drafts.guarded, ...down];
}

/** What stands at `file` in the drafts folder; throws when a step of the way is a link, or nothing. */
export function reach(drafts: DraftsFolder, file: string): BigIntStats {
  let info: BigIntStats | null = null;
  for (const step of wayTo(drafts, file)) {
    info = standsAt(step.path);
    if (info === null) throw new DraftUnreachable('gone', step.shown);
    if (info.isSymbolicLink()) throw new DraftUnreachable('link', step.shown);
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

/** The bytes of the regular file `file` of the drafts folder, at most `maxBytes`, and its state. */
export async function readBelow(drafts: DraftsFolder, file: string, maxBytes: number) {
  if (!reach(drafts, file).isFile()) throw new DraftUnreachable('no-file', file);
  const handle = await open(placeOf(drafts, file), OPEN);
  try {
    const opened = await handle.stat({ bigint: true });
    // Looked at again now that it is open: what is read is the file at the end of a way without links.
    const now = reach(drafts, file);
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
