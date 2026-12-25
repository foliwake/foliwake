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

/** A channel's head: the part of its ref an inspection uses. */
export interface Head {
  siteRelease: SiteReleaseId;
  generation: number | null;
  committedAt: string | null;
}

/** A channel's ref as this request read it. `absent`: the channel has no release. */
export type PinnedRef = ({ status: 'known' } & Head) | { status: 'absent' } | { status: 'unreadable' };

export type PinnedRefs = Record<Channel, PinnedRef>;

const unavailable = (what: string, reason: string) =>
  new InspectError('STORE_UNAVAILABLE', `the ${what} could not be read`, { reason });

const MAX_TEXT = 100;

/** A short text of a record (a time, a kind); null for anything else. */
const shortText = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= MAX_TEXT ? value : null;

function pinnedRef(read: RecordRead): PinnedRef {
  if (read.status === 'missing') return { status: 'absent' };
  const value = read.status === 'ok' ? (read.value as Record<string, unknown> | null) : null;
  const id = value?.site_release;
  if (typeof id !== 'string' || !SITE_RELEASE_PATTERN.test(id)) return { status: 'unreadable' };
  const generation = typeof value?.generation === 'number' ? value.generation : null;
  return {
    status: 'known',
    siteRelease: id as SiteReleaseId,
    generation,
    committedAt: shortText(value?.committed_at),
  };
}

/** Both heads, read once: the whole request works on these. */
export async function pinRefs(storage: InspectStorage, memory: RecordMemory, channel: Channel): Promise<PinnedRefs> {
  const live = memory.remember(await storage.ref('live'));
  const preview = memory.remember(await storage.ref('preview'));
  const refs = { live: pinnedRef(live), preview: pinnedRef(preview) };
  const asked = channel === 'live' ? live : preview;
  if (refs[channel].status === 'unreadable') throw unavailable(`${channel} ref`, asked.status);
  if (refs[channel].status === 'absent') {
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

const CONTENT_RELEASE = /^cr_[0-9a-f]{64}$/;
const CODE_RELEASE = /^cd_[0-9a-f]{64}$/;

/** Whether the IDs a site release names are IDs. A record that names anything else is not read further. */
function namesReleases({ content_release, code_release, parent }: SiteReleaseRecord): boolean {
  const known = parent === null || (typeof parent === 'string' && SITE_RELEASE_PATTERN.test(parent));
  return known && CONTENT_RELEASE.test(content_release) && CODE_RELEASE.test(code_release);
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
    kind: shortText(record?.operation?.kind),
    createdAt: shortText(record?.created_at),
    committedAt,
    membership,
    current: membership === 'current',
  };
}

function withoutRecord(id: string, membership: Membership, stoppedBy: StopReason | null = null): ResolvedRelease {
  const release = publicRelease(id, null, membership, null);
  return { release, record: null, history: { parent: null, child: null }, stoppedBy };
}

function ofChain(answer: ChainAnswer, target: string, head: Head): ResolvedRelease {
  if (answer.status === 'absent') {
    throw new InspectError('INSPECT_RELEASE_UNKNOWN', 'the release is not in the live history of this site');
  }
  if (answer.status !== 'current' && answer.status !== 'proven') {
    return withoutRecord(target, answer.status, answer.status === 'unverified' ? answer.stoppedBy : null);
  }
  if (!namesReleases(answer.record)) return withoutRecord(target, 'broken');
  const committedAt = answer.status === 'current' ? head.committedAt : null;
  const child = answer.status === 'proven' ? answer.child : null;
  const release = publicRelease(target, answer.record, answer.status, committedAt);
  return { release, record: answer.record, history: { parent: answer.parent, child }, stoppedBy: null };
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
    const record = chainRecordOf(id, read.status === 'ok' ? read.value : undefined, options.site);
    return namesReleases(record) ? record : null;
  } catch (error) {
    if (error instanceof HistoryUnavailable) return null;
    throw error;
  }
}

async function previewRelease(options: ResolveOptions, head: Head): Promise<ResolvedRelease> {
  const record = await readSiteRelease(options, head.siteRelease);
  if (record === null) return withoutRecord(head.siteRelease, 'broken');
  const release = publicRelease(head.siteRelease, record, 'current', head.committedAt);
  return { release, record, history: { parent: null, child: null }, stoppedBy: null };
}

async function liveRelease(options: ResolveOptions, head: Head): Promise<ResolvedRelease> {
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
  const head = options.refs[options.channel];
  if (head.status !== 'known') throw unavailable(`${options.channel} ref`, head.status); // pinRefs refused it already
  return options.channel === 'preview' ? previewRelease(options, head) : liveRelease(options, head);
}
