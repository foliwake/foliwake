// What is known of an instance's copies: `<instance>/last-good.json` in the bucket, and the same document in a small
// file on the server. Three states of a copy are kept apart, because each proves more than the one before it:
//   uploaded    the bucket took all of it;
//   readBack    it was read from the bucket again and is the file that was sent: a good copy;
//   rehearsed   a server was brought back from it. Nothing here does that; what is recorded is kept and shown.
// The document holds names, times, sizes and hashes, no secret.
import { z } from 'zod';

import { DataBackupError } from '../data-files.js';
import type { InstanceManifest } from '../manifest.js';
import { isCopyName } from './names.js';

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

/** There is a record, and it cannot be used. That is not the same as none: it is never written over. */
export class UnreadableRecord extends DataBackupError {
  constructor(
    where: string,
    why = 'it is damaged, of another instance, or was written by a newer version of Foliwake',
  ) {
    super(`${where} cannot be read: ${why}. It is left as it is; move it away if nobody needs it.`);
  }
}

/** The states of a copy that a record names. */
export const STATES = ['uploaded', 'readBack', 'rehearsed', 'monthly'] as const;

const isNamedRight = (known: CopyRecord): boolean =>
  STATES.map((state) => known[state]).every((copy) => copy === null || isCopyName(known.instance, copy.object));

function parsed(text: string): CopyRecord | null {
  try {
    const { success, data } = record.safeParse(JSON.parse(text));
    return success && isNamedRight(data) ? data : null;
  } catch {
    return null;
  }
}

/** The record in `text`, which lies at `where`. `instance`: whose it must be; null: anybody's. */
export function recordOf(text: string, instance: string | null, where: string): CopyRecord {
  const known = text.length > MAX_RECORD_BYTES ? null : parsed(text);
  if (known === null || (instance !== null && known.instance !== instance)) throw new UnreadableRecord(where);
  return known;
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
 * The newer of two copies, by `timeOf`; of two alike, `next`. A time from the future is of a wrong clock: such a copy
 * neither replaces one with a real time nor hides it.
 */
function newer(known: Copy | null, next: Copy | null, now: Date, timeOf: (copy: Copy) => string): Copy | null {
  if (known === null || next === null) return known ?? next;
  const isKnownWrong = isInFuture(timeOf(known), now);
  if (isKnownWrong !== isInFuture(timeOf(next), now)) return isKnownWrong ? next : known;
  return Date.parse(timeOf(known)) > Date.parse(timeOf(next)) ? known : next;
}

/** When its archive was made: an old archive that is sent again is no newer copy. */
const madeAt = (copy: Copy): string => copy.madeAt;
const reachedAt = (copy: Copy): string => copy.at;

/** What two records know together, on the server and in the bucket alike: of each state the newer copy. */
export function merged(known: CopyRecord, news: Partial<CopyRecord>, now: Date): CopyRecord {
  const { uploaded = null, readBack = null, rehearsed = null, monthly = null } = news;
  return {
    ...known,
    uploaded: newer(known.uploaded, uploaded, now, reachedAt),
    readBack: newer(known.readBack, readBack, now, madeAt),
    rehearsed: newer(known.rehearsed, rehearsed, now, reachedAt),
    monthly: newer(known.monthly, monthly, now, reachedAt),
  };
}

/** `2026-12-30` … the month a time is in, by UTC. */
export const monthOf = (at: string): string => at.slice(0, 7);

/** Whether this month has a copy of its own already. */
export const hasMonthly = (known: CopyRecord, now: Date): boolean =>
  known.monthly !== null && monthOf(known.monthly.at) === monthOf(now.toISOString());
