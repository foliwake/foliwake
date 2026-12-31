// What the check for a newer engine keeps in the data folder, as one record: when the server last asked, whether that
// request came to its end, and the last good answer. It is always written whole. Each part is read on its own, so a
// damaged answer does not lose the time of the request.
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

export interface Known {
  answer: Answer | null;
  /** A request began after `answer`, and how it ended was not written down: a newer answer may be lost. */
  isUnfinished: boolean;
}

export interface Memory extends Known {
  askedAt: number | null;
}

const NOTHING: Memory = { askedAt: null, answer: null, isUnfinished: false };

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
    if (statSync(file).size > MAX_BYTES) return NOTHING;
    const { askedAt, answer, isUnfinished } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    return { askedAt: timeOf(askedAt), answer: answerOf(answer), isUnfinished: isUnfinished === true };
  } catch {
    return NOTHING;
  }
}

/** False: it cannot be written. */
export function writeMemory(dataDir: string, memory: Memory): boolean {
  try {
    publishFile(path.join(dataDir, FILE), `${JSON.stringify(memory)}\n`);
    return true;
  } catch {
    return false;
  }
}
