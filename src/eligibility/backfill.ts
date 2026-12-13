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

import { type ChainSets, IncompleteHistory, readChain, setsAsArrays } from './chain.js';
import {
  JSON_TYPE,
  type SiteReleaseId,
  type SiteReleaseRecord,
  channelPrefix,
  refKey,
  siteReleaseKey,
} from '../publish/records.js';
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
}

export type BackfillState = 'no_history' | 'already_indexed' | 'written' | 'lagging';

export interface BackfillReport {
  channel: Channel;
  state: BackfillState;
  /** The release indexed (or found indexed). */
  head: SiteReleaseId | null;
  root: Digest | null;
  epoch: number | null;
  passes: number;
  /** `lagging`: how many releases the head is ahead of the release indexed. */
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

async function readHead(
  store: Store,
  channel: Channel,
): Promise<{ id: SiteReleaseId; record: SiteReleaseRecord } | null> {
  const ref = await store.get(refKey(channel));
  if (ref.status !== 'ok') return null;
  const id = (JSON.parse(ref.body.toString('utf8')) as { site_release?: unknown }).site_release;
  if (typeof id !== 'string') return null;
  const got = await store.get(siteReleaseKey(id as SiteReleaseId, channelPrefix(channel)));
  if (got.status !== 'ok') throw new BackfillError('ELIGIBILITY_HISTORY_INCOMPLETE', `the head ${id} is missing`);
  return { id: id as SiteReleaseId, record: JSON.parse(got.body.toString('utf8')) as SiteReleaseRecord };
}

/** The head's own field: a root (nothing to do), a rootless form (its epoch), none, or refused when malformed. */
function headField(id: SiteReleaseId, record: SiteReleaseRecord) {
  if (!Object.hasOwn(record, 'eligibility')) return null;
  const parsed = parseEligibilityField(record.eligibility);
  if (!parsed.ok) throw new BackfillError('ELIGIBILITY_FIELD_MALFORMED', `${id}: ${parsed.message}`);
  return parsed.value;
}

/** The sets of the head's history, reusing the last pass's only when this walk reaches its very release. */
async function setsOf(request: BackfillRequest, head: SiteReleaseId, previous: Indexed | null) {
  const read = await readChain(request.store, request.channel, head, previous?.head ?? null);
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
  const { sets, epoch: chainEpoch } = await setsOf(request, head.id, previous);
  // A rootless head names its epoch; a head record must carry the same, or readers refuse it.
  const epoch = field ? field.epoch : chainEpoch;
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

/** How many releases the head is ahead of `indexed`, or the whole history when it does not reach it. */
async function behindBy(request: BackfillRequest, head: SiteReleaseId, indexed: SiteReleaseId): Promise<number> {
  const read = await readChain(request.store, request.channel, head, indexed);
  return read.releases.length;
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
    const head = await readHead(request.store, request.channel);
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
  const head = await readHead(request.store, request.channel);
  if (!head || head.id === previous!.head) return report(request, 'written', passes, previous!);
  const behind = await behindBy(request, head.id, previous!.head);
  return { ...report(request, 'lagging', passes, previous!), behind };
}
