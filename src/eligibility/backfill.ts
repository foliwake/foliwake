// `foliwake eligibility backfill` (eligibility index design §10.1): the index of a head that carries none, from
// its complete history (chain.ts: records only), written as a head record `eligibility/heads/<sr>.json`
// create-only, after the shards and the root. Never partial: a history that cannot be read whole, or that fits
// no layout, writes no head record. While the head moves, at most five passes; a later pass reuses the sets of
// the release it indexed only when its walk reaches that very release.
//
// Correctness rests on create-only writes of content-addressed pieces and of a record keyed by an immutable
// release id: two runs write the same bytes, and different bytes under a key stop the command. The state lease
// that `fenced` takes is the storage-move fence only (a moved site's old storage gets no writes); nothing here
// depends on it for the index's correctness, and no lock of a process or a host is added.
import {
  type Channel,
  type Digest,
  type StoredPiece,
  buildEligibilityIndex,
  buildHeadRecord,
  eligibilityHeadKey,
  eligibilityPieceKey,
  parseEligibilityField,
} from '@foliwake/release-formats/eligibility';
import { putEntryObject } from '@foliwake/versioned-repository/foliwake-records';

import { type ChainSets, IncompleteHistory, type KnownHead, readChain, readRefHead, setsAsArrays } from './chain.js';
import { JSON_TYPE, type SiteReleaseId, type SiteReleaseRecord } from '../publish/records.js';
import { forEachBounded } from '../shared/bounded.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';

const MAX_PASSES = 5;
const UPLOADS_AT_ONCE = 8;

export interface BackfillRequest {
  store: Store;
  site: string;
  channel: Channel;
  /** Runs one batch of writes inside the site's state lease, after its storage binding is checked again. */
  fenced: <T>(writes: () => Promise<T>) => Promise<T>;
  maxPasses?: number;
  /** The store's own binding names this site (legacy reference names are then accepted, see readRefHead). */
  boundToSite?: boolean;
}

export type BackfillState = 'no_history' | 'already_indexed' | 'written' | 'lagging' | 'diverged';

export interface BackfillReport {
  channel: Channel;
  state: BackfillState;
  /** The release indexed (or found indexed). */
  head: SiteReleaseId | null;
  root: Digest | null;
  epoch: number | null;
  passes: number;
  /** `lagging`: how many releases the head is ahead of the release indexed (`diverged`: its history does not
   * reach that release at all). */
  behind: number;
}

/** A refusal: the command stops and writes nothing more. */
export class BackfillError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BackfillError';
  }
}

/** What one pass indexed: the release, its sets and epoch, kept for the next pass's reuse. */
interface Indexed {
  head: SiteReleaseId;
  sets: ChainSets;
  epoch: number;
  root: Digest;
}

/** The channel's head, strictly: a malformed reference or head record is an incomplete history. */
async function readHead(request: BackfillRequest) {
  try {
    return await readRefHead(request.store, request.site, request.channel, request.boundToSite);
  } catch (error) {
    if (error instanceof IncompleteHistory) throw new BackfillError('ELIGIBILITY_HISTORY_INCOMPLETE', error.message);
    throw error;
  }
}

/** The head's own field: a root (nothing to do), a rootless form (its epoch), none, or refused when malformed. */
function headField(id: SiteReleaseId, record: SiteReleaseRecord) {
  if (!Object.hasOwn(record, 'eligibility')) return null;
  const parsed = parseEligibilityField(record.eligibility);
  if (!parsed.ok) throw new BackfillError('ELIGIBILITY_FIELD_MALFORMED', `${id}: ${parsed.message}`);
  return parsed.value;
}

/** The sets of the head's history, reusing the last pass's only when this walk reaches its very release. */
async function setsOf(request: BackfillRequest, head: KnownHead, previous: Indexed | null) {
  const read = await readChain(request.store, request.channel, head.id, previous?.head ?? null, head);
  if (read.malformed.length) {
    const message = `releases with a malformed eligibility field: ${read.malformed.join(', ')}; run verify`;
    throw new BackfillError('ELIGIBILITY_FIELD_MALFORMED', message);
  }
  if (!previous || read.stoppedAt !== previous.head) return { sets: read.sets, epoch: read.epoch };
  for (const [name, members] of Object.entries(read.sets))
    for (const member of members) previous.sets[name]!.add(member);
  return { sets: previous.sets, epoch: Math.max(previous.epoch, read.epoch) };
}

/** Create-only writes; other bytes under a key are an integrity error that stops the command. */
async function putCreateOnly(store: Store, key: string, bytes: Uint8Array): Promise<void> {
  try {
    await putEntryObject(store, key, bytes, JSON_TYPE);
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'integrity') throw error;
    throw new BackfillError(
      'ELIGIBILITY_HEAD_CONFLICT',
      `${key} already holds other bytes; nothing was overwritten; run verify`,
    );
  }
}

/** Shards (a few at once), then the root, inside the fence. */
function uploadPieces(request: BackfillRequest, pieces: StoredPiece[]): Promise<void> {
  const { store, channel } = request;
  const put = (piece: StoredPiece) => putCreateOnly(store, eligibilityPieceKey(channel, piece.digest), piece.bytes);
  return request.fenced(async () => {
    await forEachBounded(pieces.slice(0, -1), UPLOADS_AT_ONCE, put);
    await put(pieces.at(-1)!);
  });
}

/** One pass: the index of `head` and its head record, or a refusal. */
async function indexHead(
  request: BackfillRequest,
  head: { id: SiteReleaseId; record: SiteReleaseRecord },
  previous: Indexed | null,
) {
  const field = headField(head.id, head.record);
  const { sets, epoch } = await setsOf(request, head, previous);
  // The head record carries the highest epoch on the chain; a rootless head must name that same epoch, or
  // publishers would refuse the record (or the record would lower the history's epoch).
  if (field && field.epoch !== epoch) {
    const message = `${head.id} names epoch ${field.epoch}, its history's highest is ${epoch}; run verify`;
    throw new BackfillError('ELIGIBILITY_LINEAGE_INCONSISTENT', message);
  }
  const built = buildEligibilityIndex({ site: request.site, channel: request.channel, sets: setsAsArrays(sets) });
  if (built.status === 'overflow') {
    const why = built.diagnostics.map((item) => item.message).join('; ');
    throw new BackfillError('ELIGIBILITY_INDEX_OVERFLOW', `the history fits no layout of format 1: ${why}`);
  }
  await uploadPieces(request, [...built.shards, built.root]);
  const { site, channel } = request;
  const record = buildHeadRecord({ site, channel, siteRelease: head.id, root: built.root.digest, epoch });
  const key = eligibilityHeadKey(request.channel, head.id);
  await request.fenced(() => putCreateOnly(request.store, key, record));
  return { head: head.id, sets, epoch, root: built.root.digest } satisfies Indexed;
}

/** How many releases the head is ahead of `indexed`; null when its history does not reach that release. */
async function behindBy(request: BackfillRequest, head: SiteReleaseId, indexed: SiteReleaseId): Promise<number | null> {
  const read = await readChain(request.store, request.channel, head, indexed);
  return read.stoppedAt === indexed ? read.releases.length : null;
}

function report(request: BackfillRequest, state: BackfillState, passes: number, indexed: Partial<Indexed> = {}) {
  const { head = null, root = null, epoch = null } = indexed;
  return { channel: request.channel, state, head, root, epoch, passes, behind: 0 } satisfies BackfillReport;
}

/** Writes the head record of the channel's current head, following it while it moves (bounded). */
export async function backfillEligibility(request: BackfillRequest): Promise<BackfillReport> {
  let previous: Indexed | null = null;
  const passes = request.maxPasses ?? MAX_PASSES;
  for (let pass = 1; pass <= passes; pass += 1) {
    const head = await readHead(request);
    if (!head) return report(request, 'no_history', pass);
    if (previous?.head === head.id) return report(request, 'written', pass - 1, previous);
    const field = headField(head.id, head.record);
    if (field?.root)
      return report(request, 'already_indexed', pass - 1, { head: head.id, root: field.root, epoch: field.epoch });
    try {
      previous = await indexHead(request, head, previous);
    } catch (error) {
      if (error instanceof IncompleteHistory) throw new BackfillError('ELIGIBILITY_HISTORY_INCOMPLETE', error.message);
      throw error;
    }
  }
  const head = await readHead(request);
  if (!head || head.id === previous!.head) return report(request, 'written', passes, previous!);
  const behind = await behindBy(request, head.id, previous!.head);
  // A head whose history does not reach the release indexed (a fork, a restored store) is not "ahead".
  if (behind === null) return report(request, 'diverged', passes, previous!);
  return { ...report(request, 'lagging', passes, previous!), behind };
}
