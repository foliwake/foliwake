// Checking a kept prefix against the store again (docs/contracts/media-catalog.md §5), and rebuilding the state of
// its part that still holds when the check fails.
import { type Digest, digestBytes } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { Replay } from './replay.js';
import { getChecked, readStored } from './stored.js';
import type { CatalogScope } from './types.js';

/** One authenticated entry of a kept prefix: where it is stored and the digest of its bytes. */
export interface KeptEntry {
  key: string;
  digest: Digest;
}

/** How many entries are read at once when a kept prefix is checked. */
const CONCURRENCY = 16;

/** A kept entry that is no longer stored as it was, by its place in the prefix. */
export class PrefixDamage extends CatalogIntegrityError {
  constructor(
    readonly index: number,
    message: string,
  ) {
    super(message);
  }
}

/** The problem of one kept entry, or null when it is stored as it was: by its bytes, without parsing them. */
async function problemOf(store: Pick<Store, 'get'>, { key, digest }: KeptEntry): Promise<string | null> {
  try {
    const stored = await getChecked(store, key);
    if (stored.status !== 'ok') return `${key} is missing`;
    return digestBytes(stored.body) === digest ? null : `${key} is not the entry the chain names`;
  } catch (error) {
    if (error instanceof CatalogIntegrityError) return error.message;
    throw error;
  }
}

/**
 * Checks every kept entry; throws PrefixDamage for the first one (by place) that is not stored as it was. Each damage
 * is reported to `onDamage` as soon as it is found; damage wins over a store error another read met at the same
 * time: the evidence is never lost.
 */
export async function verifyPrefix(
  store: Pick<Store, 'get'>,
  kept: readonly KeptEntry[],
  onDamage: (damage: PrefixDamage) => void = () => undefined,
): Promise<void> {
  let next = 0;
  const damaged: { index: number; problem: string }[] = [];
  const failed: unknown[] = [];
  const worker = async () => {
    while (next < kept.length && damaged.length === 0 && failed.length === 0) {
      const index = next++;
      try {
        const problem = await problemOf(store, kept[index]!);
        if (!problem) continue;
        damaged.push({ index, problem });
        onDamage(new PrefixDamage(index, problem)); // at once, not after the other reads end
      } catch (error) {
        failed.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (damaged.length > 0) {
    const first = damaged.reduce((a, b) => (b.index < a.index ? b : a));
    throw new PrefixDamage(first.index, first.problem);
  }
  if (failed.length > 0) throw failed[0];
}

/**
 * The state after the first `count` kept entries, read again by their keys and held to their digests: the last good
 * state of a prefix whose entry `count` is damaged. It stops early at any entry that no longer holds.
 */
export async function replayKept(
  store: Pick<Store, 'get'>,
  scope: CatalogScope,
  kept: readonly KeptEntry[],
  count: number,
): Promise<Replay> {
  const replay = new Replay(scope);
  for (const { key, digest } of kept.slice(0, count)) {
    try {
      const stored = await readStored(store, key);
      if (stored?.digest !== digest) break;
      replay.apply(stored.record, digest);
    } catch (error) {
      if (error instanceof CatalogIntegrityError) break;
      throw error;
    }
  }
  return replay;
}
