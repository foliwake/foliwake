// Which release an inspection draws: the preview the preview ref names, or a release of the live history, proven
// from the live head by the bounded walk (walk-chain.ts).
import { SITE_RELEASE_PATTERN, HistoryUnavailable, chainRecordOf } from '../history/chain-record.js';
import type { Channel, SiteReleaseId, SiteReleaseRecord } from '../publish/records.js';
import type { InspectStorage } from './boundary.js';
import type { RequestBudget } from './budget.js';
import type { Membership, PublicRelease } from './graph-json.js';
import type { RecordMemory } from './record-memory.js';
import type { RecordRead } from './record-reads.js';
import { InspectError, type StopReason } from './stop.js';
import { type ChainAnswer, walkChain } from './walk-chain.js';

/** The part of a channel's ref an inspection uses. */
export interface PinnedRef {
  siteRelease: SiteReleaseId;
  generation: number | null;
  committedAt: string | null;
}

/** The heads as this request read them. Null: the channel has no release. */
export interface PinnedRefs {
  live: PinnedRef | null;
  preview: PinnedRef | null;
}

const unavailable = (what: string, reason: string) =>
  new InspectError('STORE_UNAVAILABLE', `the ${what} could not be read`, { reason });

function pinnedRef(read: RecordRead, channel: Channel, needed: boolean): PinnedRef | null {
  if (read.status === 'missing') return null;
  const value = read.status === 'ok' ? (read.value as Record<string, unknown> | null) : null;
  const id = value?.site_release;
  if (typeof id !== 'string' || !SITE_RELEASE_PATTERN.test(id)) {
    if (needed) throw unavailable(`${channel} ref`, read.status);
    return null; // the retention scan reports it
  }
  const generation = typeof value?.generation === 'number' ? value.generation : null;
  const committedAt = typeof value?.committed_at === 'string' ? value.committed_at : null;
  return { siteRelease: id as SiteReleaseId, generation, committedAt };
}

/** Both heads, read once: the whole request works on these. */
export async function pinRefs(storage: InspectStorage, memory: RecordMemory, channel: Channel): Promise<PinnedRefs> {
  const live = memory.remember(await storage.ref('live'));
  const preview = memory.remember(await storage.ref('preview'));
  const refs = {
    live: pinnedRef(live, 'live', channel === 'live'),
    preview: pinnedRef(preview, 'preview', channel === 'preview'),
  };
  if (refs[channel] === null) {
    throw new InspectError('INSPECT_NO_RELEASE', `the site has no ${channel} release`, { channel });
  }
  return refs;
}

export interface ResolvedRelease {
  release: PublicRelease;
  record: SiteReleaseRecord | null;
  history: { parent: string | null; child: string | null };
  stoppedBy: StopReason | null;
}

function publicRelease(
  id: string,
  record: SiteReleaseRecord | null,
  membership: Membership,
  committedAt: string | null,
): PublicRelease {
  return {
    siteRelease: id,
    contentRelease: record?.content_release ?? null,
    codeRelease: record?.code_release ?? null,
    kind: record?.operation?.kind ?? null,
    createdAt: record?.created_at ?? null,
    committedAt,
    membership,
    current: membership === 'current',
  };
}

function ofChain(answer: ChainAnswer, target: string, head: PinnedRef): ResolvedRelease {
  if (answer.status === 'absent') {
    throw new InspectError('INSPECT_RELEASE_UNKNOWN', 'the release is not in the live history of this site');
  }
  if (answer.status === 'current' || answer.status === 'proven') {
    const committedAt = answer.status === 'current' ? head.committedAt : null;
    const child = answer.status === 'proven' ? answer.child : null;
    const release = publicRelease(target, answer.record, answer.status, committedAt);
    return { release, record: answer.record, history: { parent: answer.parent, child }, stoppedBy: null };
  }
  const stoppedBy = answer.status === 'unverified' ? answer.stoppedBy : null;
  const release = publicRelease(target, null, answer.status, null);
  return { release, record: null, history: { parent: null, child: null }, stoppedBy };
}

export interface ResolveOptions {
  site: string;
  channel: Channel;
  at: string | null;
  refs: PinnedRefs;
  storage: InspectStorage;
  memory: RecordMemory;
  budget: RequestBudget;
}

/** The site release record of `id`; null when it cannot be used (missing, invalid, too large, of another site). */
export async function readSiteRelease(
  options: Pick<ResolveOptions, 'site' | 'channel' | 'storage' | 'memory'>,
  id: string,
): Promise<SiteReleaseRecord | null> {
  if (!SITE_RELEASE_PATTERN.test(id)) return null;
  const read = options.memory.remember(await options.storage.siteRelease(options.channel, id as SiteReleaseId));
  if (read.status === 'failed') throw unavailable('site release', read.message);
  try {
    return chainRecordOf(id, read.status === 'ok' ? read.value : undefined, options.site);
  } catch (error) {
    if (error instanceof HistoryUnavailable) return null;
    throw error;
  }
}

async function previewRelease(options: ResolveOptions, head: PinnedRef): Promise<ResolvedRelease> {
  const record = await readSiteRelease(options, head.siteRelease);
  const membership = record === null ? 'broken' : 'current';
  const release = publicRelease(head.siteRelease, record, membership, record === null ? null : head.committedAt);
  return { release, record, history: { parent: null, child: null }, stoppedBy: null };
}

async function liveRelease(options: ResolveOptions, head: PinnedRef): Promise<ResolvedRelease> {
  const { site, storage, memory, budget } = options;
  const target = options.at ?? head.siteRelease;
  const reads = {
    siteRelease: async (channel: 'live', id: SiteReleaseId) => memory.remember(await storage.siteRelease(channel, id)),
  };
  try {
    return ofChain(await walkChain(reads, { site, head: head.siteRelease, target, budget }), target, head);
  } catch (error) {
    if (error instanceof HistoryUnavailable) throw unavailable('live history', error.message);
    throw error;
  }
}

/** The release to draw. Throws INSPECT_RELEASE_UNKNOWN only when the whole history was walked without finding it. */
export function resolveRelease(options: ResolveOptions): Promise<ResolvedRelease> {
  const head = options.refs[options.channel]!; // pinRefs refused a channel without a release
  return options.channel === 'preview' ? previewRelease(options, head) : liveRelease(options, head);
}
