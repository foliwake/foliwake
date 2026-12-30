// What the checks for a newer engine found, in a small file of the data folder: a server that starts again neither
// asks again within the day nor forgets a security release. The file is a convenience: when it cannot be read or
// written, the server goes on with what it has in memory.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { publishFile } from '../shared/publish-file.js';
import { parseFeed } from './feed.js';

const FILE = '.engine-updates.json';

const time = z.iso.datetime();

const memoryForm = z.object({
  version: z.literal(1),
  /** When the server last asked, whatever came of it; null: never. */
  attemptedAt: time.nullable(),
  /** When an answer last was right: a list, or that there is no release yet. */
  confirmedAt: time.nullable(),
  /** Since when every check has failed; null: the last one worked. */
  failedSince: time.nullable(),
  /** The last right list, as it came. */
  feed: z.string().nullable(),
});

export type Memory = z.infer<typeof memoryForm>;

export const NOTHING_KNOWN: Memory = {
  version: 1,
  attemptedAt: null,
  confirmedAt: null,
  failedSince: null,
  feed: null,
};

/** A time that is still to come is of a wrong clock: nothing in such a file can be placed. */
const isPast = ({ attemptedAt, confirmedAt, failedSince }: Memory): boolean =>
  [attemptedAt, confirmedAt, failedSince].every((at) => at === null || Date.parse(at) <= Date.now());

const isFeedRight = ({ feed }: Memory): boolean => feed === null || parseFeed(feed) !== null;

export function readMemory(dataDir: string | null): Memory {
  if (dataDir === null) return NOTHING_KNOWN;
  try {
    const memory = memoryForm.parse(JSON.parse(readFileSync(path.join(dataDir, FILE), 'utf8')));
    return isPast(memory) && isFeedRight(memory) ? memory : NOTHING_KNOWN;
  } catch {
    return NOTHING_KNOWN;
  }
}

export function writeMemory(dataDir: string | null, memory: Memory): void {
  if (dataDir === null) return;
  try {
    publishFile(path.join(dataDir, FILE), `${JSON.stringify(memory)}\n`);
  } catch {
    // A full disk or a folder that is read only: the next start asks again, and that is all.
  }
}
