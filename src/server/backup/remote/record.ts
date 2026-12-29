// What is known of an instance's copies: `<instance>/last-good.json` in the bucket, and the same document in a small
// file on the server. Three states of a copy are kept apart, because each proves more than the one before it:
//   uploaded    the bucket took all of it;
//   readBack    it was read from the bucket again and is the file that was sent: a good copy;
//   rehearsed   a server was brought back from it. Nothing here does that; what is recorded is kept and shown.
// The document holds names, times, sizes and hashes, no secret.
import { z } from 'zod';

import type { InstanceManifest } from '../manifest.js';

/** A text that is printed: no control character may reach a terminal, whoever wrote the document. */
const shown = z
  .string()
  .max(2000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/); // eslint-disable-line no-control-regex
const time = z.iso.datetime();

const copy = z.object({
  /** When the copy reached this state. */
  at: time,
  /** When the archive in it was made: what is newer is not in it. */
  madeAt: time,
  /** Its name in the bucket. */
  object: shown,
  /** Of the encrypted file, as it is in the bucket. */
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** What the server ran. */
  engine: z.object({ version: shown, build: shown.nullable() }),
  image: z.object({ ref: shown.nullable(), digest: shown.nullable() }),
});

const record = z.object({
  version: z.literal(1),
  instance: shown,
  uploaded: copy.nullable(),
  readBack: copy.nullable(),
  rehearsed: copy.nullable(),
  /** The last copy below `monthly/` that was read back. */
  monthly: copy.nullable(),
});

export type Copy = z.infer<typeof copy>;
export type CopyRecord = z.infer<typeof record>;
export type CopySource = Pick<Copy, 'madeAt' | 'engine' | 'image'>;

export const RECORD_NAME = 'last-good.json';
export const MAX_RECORD_BYTES = 64 * 1024;

/** The clocks of two computers may differ a little. */
export const CLOCK_TOLERANCE_MS = 5 * 60_000;

export const emptyRecord = (instance: string): CopyRecord => ({
  version: 1,
  instance,
  uploaded: null,
  readBack: null,
  rehearsed: null,
  monthly: null,
});

export const recordText = (value: CopyRecord): string => `${JSON.stringify(value, null, 2)}\n`;

/** The record in a text; null when it is none of this instance. */
export function recordOf(text: string, instance: string): CopyRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const result = record.safeParse(value);
  return result.success && result.data.instance === instance ? result.data : null;
}

/** What an archive's manifest says of the server in it. */
export function sourceOf({ madeAt, engine, server, image }: Omit<InstanceManifest, 'sites'>): CopySource {
  return {
    madeAt,
    engine: server?.engine ?? engine,
    image: { ref: server?.image ?? image.ref, digest: image.digest },
  };
}

export const isInFuture = (at: string, now: Date): boolean => Date.parse(at) > now.getTime() + CLOCK_TOLERANCE_MS;

/**
 * The newer of two copies, by when their archives were made: an old archive that is sent again is no newer copy. One
 * from the future was made with a wrong clock, and must not hide every later one.
 */
export function newerCopy(known: Copy | null, next: Copy, now: Date): Copy {
  if (known === null || isInFuture(known.madeAt, now)) return next;
  return Date.parse(known.madeAt) > Date.parse(next.madeAt) ? known : next;
}

/** `2026-12-30` … the month a time is in, by UTC. */
export const monthOf = (at: string): string => at.slice(0, 7);

/** Whether this month has a copy of its own already. */
export const hasMonthly = (known: CopyRecord | null, now: Date): boolean =>
  known?.monthly != null && monthOf(known.monthly.at) === monthOf(now.toISOString());
