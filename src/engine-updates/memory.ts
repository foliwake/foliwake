// What the check for a newer engine keeps in the data folder: when the server last asked, and the last good answer.
// Each part is read on its own, so a damaged answer does not lose the time of the request.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { publishFile } from '../shared/publish-file.js';
import { type ReleaseFeed, parseFeed } from './feed.js';

const FILE = '.engine-updates.json';
/** A right file is far smaller. */
const MAX_BYTES = 256 * 1024;

/** `feed` null: there was no release yet. Times are in milliseconds. */
export interface Answer {
  at: number;
  feed: ReleaseFeed | null;
}

export interface Memory {
  askedAt: number | null;
  answer: Answer | null;
}

/** A time that is still to come is of a wrong clock and says nothing. */
const timeOf = (value: unknown): number | null => (typeof value === 'number' && value <= Date.now() ? value : null);

function answerOf(value: unknown): Answer | null {
  const { at, feed } = (value ?? {}) as { at?: unknown; feed?: unknown };
  const time = timeOf(at);
  if (time === null) return null;
  if (feed === null) return { at: time, feed };
  const right = parseFeed(JSON.stringify(feed));
  return right && { at: time, feed: right };
}

export function readMemory(dataDir: string): Memory {
  const file = path.join(dataDir, FILE);
  try {
    if (statSync(file).size > MAX_BYTES) return { askedAt: null, answer: null };
    const { askedAt, answer } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    return { askedAt: timeOf(askedAt), answer: answerOf(answer) };
  } catch {
    return { askedAt: null, answer: null };
  }
}

/** Puts `change` into the file as it is now: another server may have written it. False: it cannot be written. */
export function updateMemory(dataDir: string, change: Partial<Memory>): boolean {
  try {
    publishFile(path.join(dataDir, FILE), `${JSON.stringify({ ...readMemory(dataDir), ...change })}\n`);
    return true;
  } catch {
    return false;
  }
}
