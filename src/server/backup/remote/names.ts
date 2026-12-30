// The names in the bucket: `<instance>/daily/<UTC time>-<short hash>.tar.gz.age`. The hash is of the first bytes of the
// encrypted file. `age` encrypts with a new key each time, so no two uploads get one name, not even of one archive in
// one millisecond, and the name says nothing about the content.
import { createHash } from 'node:crypto';

/** `check`: the small objects of `data backup-check`. */
export type CopyKind = 'daily' | 'monthly' | 'check';

const ENDINGS: Record<CopyKind, string> = { daily: '.tar.gz.age', monthly: '.tar.gz.age', check: '.age' };
const COPY = /^(daily|monthly)\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{12}\.tar\.gz\.age$/;

export function objectName(instance: string, kind: CopyKind, now: Date, start: Uint8Array): string {
  const time = now.toISOString().replace(/[:.]/g, '-');
  const hash = createHash('sha256').update(start).digest('hex').slice(0, 12);
  return `${instance}/${kind}/${time}-${hash}${ENDINGS[kind]}`;
}

/** Whether `object` is the name of a copy of this instance. */
export const isCopyName = (instance: string, object: string): boolean =>
  object.startsWith(`${instance}/`) && COPY.test(object.slice(instance.length + 1));
