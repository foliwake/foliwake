// The retained channels of a site, one at a time: every release of the committed live chain (the restorable
// history: a full rollback may go back to any of them), the current preview with its evidence, and the operations
// that are pending, waiting or of unknown outcome: the entries they prepared, the release they may commit, and for a
// migration the reviewed preview it commits from. Read only: nothing is deleted.
//
// One enumeration for every reader of retention. The binding collector (binding-retention.ts) takes it fail-closed:
// a record that cannot be read ends the scan with RetentionIncomplete, never a partial answer. A reader that reports
// instead (an inspector) takes it with `report`: the problem is reported and the enumeration goes on with the next
// channel. The records are read in the same order under both policies.
import type { PublishIntent } from './db.js';
import {
  type ContentEntry,
  type ContentReleaseId,
  type KeyPrefix,
  type OperationId,
  type SiteReleaseId,
  LIVE_KEY,
  PREVIEW_KEY,
  PREVIEW_PREFIX,
  contentReleaseKey,
  siteReleaseKey,
} from './records.js';
import type { Store } from '../store/types.js';

/** Why a channel is retained. */
export type RetainedReason = 'live' | 'history' | 'preview' | 'operation' | 'migration-preview';

/** One retained channel. `entries()` gives its entries; their release records were read before it was given. */
export interface RetainedChannel {
  reason: RetainedReason;
  siteRelease: SiteReleaseId | null;
  contentRelease: ContentReleaseId | null;
  prefix: KeyPrefix;
  /** A preview site release whose evidence is kept with it; null: none. */
  evidence: SiteReleaseId | null;
  operation: OperationId | null;
  generation: number | null;
  entries(): AsyncIterable<ContentEntry>;
}

/**
 * Thrown when a fail-closed scan cannot be complete: a record that a reference, a parent or a channel names is not
 * in the store, or the history has a cycle. A collector must then keep everything; it never reads a partial scan.
 */
export class RetentionIncomplete extends Error {}

/** What a reporting scan could not read. */
export interface RetentionProblem {
  code: 'RETAINED_RELEASE_MISSING' | 'HISTORY_BROKEN' | 'RECORD_INVALID';
  key: string;
  message: string;
}

/** fail-closed: throw. report: tell `report` and go on with the next channel. */
export type ChannelPolicy = { mode: 'fail-closed' } | { mode: 'report'; report(problem: RetentionProblem): void };

export const FAIL_CLOSED: ChannelPolicy = Object.freeze({ mode: 'fail-closed' });

type Json = Record<string, unknown>;
type Records = Pick<Store, 'get'>;

/** Whether the reader has the entries of the content release at `key` already. */
export type KnownContent = (key: string) => boolean;

/** The reads of one enumeration and its policy. */
interface Scan {
  records: Records;
  policy: ChannelPolicy;
  /** A known content release is not read again: its channel is given without entries. */
  known: KnownContent;
}

const NOTHING_KNOWN: KnownContent = () => false;

/** A record a channel needs could not be used: the policy decides. Returns only under `report`. */
class Skip extends Error {}

function refuse(scan: Scan, problem: RetentionProblem, error: Error): never {
  if (scan.policy.mode === 'fail-closed') throw error;
  scan.policy.report(problem);
  throw new Skip(problem.message);
}

async function json(scan: Scan, key: string): Promise<Json | null> {
  return (await read(scan, key)).value;
}

/** A record and whether its key held anything: JSON `null` is present, a missing key is not. */
interface Read {
  present: boolean;
  value: Json | null;
}

async function read(scan: Scan, key: string): Promise<Read> {
  const object = await scan.records.get(key);
  if (object.status !== 'ok') return { present: false, value: null };
  try {
    return { present: true, value: JSON.parse(object.body.toString('utf8')) as Json | null };
  } catch (error) {
    return refuse(scan, { code: 'RECORD_INVALID', key, message: `${key} is not JSON` }, error as Error);
  }
}

/** A record the scan must read: its absence makes the scan incomplete. */
async function required(scan: Scan, key: string, why: string): Promise<Json> {
  const record = await json(scan, key);
  if (record !== null) return record;
  const message = `${key} (${why}) is not in the store`;
  return refuse(scan, { code: 'RETAINED_RELEASE_MISSING', key, message }, new RetentionIncomplete(message));
}

/** Fields of a channel beside its entries. */
type ChannelFacts = Omit<RetainedChannel, 'entries'>;

function channel(facts: ChannelFacts, list: Iterable<ContentEntry>): RetainedChannel {
  return { ...facts, entries: () => entriesOf(list) };
}

async function* entriesOf(list: Iterable<ContentEntry>): AsyncIterable<ContentEntry> {
  for (const entry of list) yield entry;
}

const ID_PATTERNS = { site: /^sr_[0-9a-f]{32}$/, content: /^cr_[0-9a-f]{64}$/ } as const;

/**
 * Under `report`, an ID that is not one is reported as RECORD_INVALID of the record that named it, and false is
 * returned: the channel is skipped. Fail-closed reads every ID as before.
 */
function validId(scan: Scan, id: unknown, kind: keyof typeof ID_PATTERNS, named: string): boolean {
  if (scan.policy.mode === 'fail-closed') return true;
  if (typeof id === 'string' && ID_PATTERNS[kind].test(id)) return true;
  scan.policy.report({ code: 'RECORD_INVALID', key: named, message: `${named} names an invalid ${kind} release ID` });
  return false;
}

/**
 * Under `report`, a ref that was read must name a site release: one that does not (`{}`, a number, JSON `null`) is
 * RECORD_INVALID of the ref, never an absent channel. Fail-closed reads it as before (a ref without a release is no
 * channel).
 */
function validRef(scan: Scan, ref: Read, key: string): boolean {
  if (scan.policy.mode === 'fail-closed' || !ref.present) return true;
  const id = ref.value?.site_release;
  if (typeof id === 'string' && ID_PATTERNS.site.test(id)) return true;
  scan.policy.report({ code: 'RECORD_INVALID', key, message: `${key} names no site release` });
  return false;
}

/** The values of `record`, taken one at a time as they are asked for; only its names are listed at once. */
function lazyValues(record: Record<string, ContentEntry>): Iterable<ContentEntry> {
  const names = Object.keys(record);
  return {
    *[Symbol.iterator]() {
      for (const name of names) yield record[name]!;
    },
  };
}

/** A content release's entries. Under `report`, a record without an entries object is RECORD_INVALID. */
function valuesOf(scan: Scan, record: Json, key: string): Iterable<ContentEntry> {
  const entries = record.entries;
  const isObject = typeof entries === 'object' && entries !== null && !Array.isArray(entries);
  if (scan.policy.mode === 'report' && !isObject) {
    refuse(scan, { code: 'RECORD_INVALID', key, message: `${key} has no entries` }, new Error(key));
  }
  return lazyValues(entries as Record<string, ContentEntry>);
}

/** What a release channel is beside its ID and prefix. */
interface ReleaseRole {
  reason: RetainedReason;
  why: string;
  operation?: OperationId | null;
  generation?: number | null;
}

/** A site release and its content release, both read before the channel is given. */
async function releaseChannel(scan: Scan, id: string, prefix: KeyPrefix, role: ReleaseRole) {
  if (!validId(scan, id, 'site', role.why)) throw new Skip(role.why);
  const srKey = siteReleaseKey(id as SiteReleaseId, prefix);
  const sr = await required(scan, srKey, role.why);
  const contentRelease = sr.content_release as ContentReleaseId;
  if (!validId(scan, contentRelease, 'content', srKey)) throw new Skip(srKey);
  const why = 'the content release of a retained site release';
  const crKey = contentReleaseKey(contentRelease as never, prefix);
  const entries = scan.known(crKey) ? [] : valuesOf(scan, await required(scan, crKey, why), crKey);
  const facts: ChannelFacts = {
    reason: role.reason,
    siteRelease: id as SiteReleaseId,
    contentRelease,
    prefix,
    evidence: prefix === PREVIEW_PREFIX ? (id as SiteReleaseId) : null,
    operation: role.operation ?? null,
    generation: role.generation ?? null,
  };
  return { sr, channel: channel(facts, entries) };
}

/** A release channel under `report`: null when it was skipped. */
async function releaseOrSkip(scan: Scan, id: string, prefix: KeyPrefix, role: ReleaseRole) {
  try {
    return await releaseChannel(scan, id, prefix, role);
  } catch (error) {
    if (error instanceof Skip) return null;
    throw error;
  }
}

function historyBroken(scan: Scan, key: string, message: string, error: Error): null {
  if (scan.policy.mode === 'fail-closed') throw error;
  scan.policy.report({ code: 'HISTORY_BROKEN', key, message });
  return null;
}

/**
 * Under `report`, a release that says nothing about its parent ends the history as a broken one, not as its first
 * release. Fail-closed reads it as before.
 */
function namesParent(scan: Scan, release: Json, id: string): boolean {
  if (scan.policy.mode === 'fail-closed' || release.parent !== undefined) return true;
  const key = siteReleaseKey(id as SiteReleaseId);
  scan.policy.report({ code: 'HISTORY_BROKEN', key, message: `${key} does not name its parent` });
  return false;
}

const HISTORY_RELEASE = 'a release of the live history';

/** Every release of the committed live chain, newest first; a missing release or a cycle stops the chain. */
async function* liveChain(scan: Scan): AsyncIterable<RetainedChannel> {
  const head = await readOrSkip(scan, LIVE_KEY);
  if (!validRef(scan, head, LIVE_KEY)) return;
  const ref = head.value;
  const seen = new Set<string>();
  const generation = typeof ref?.generation === 'number' ? ref.generation : null;
  for (let id = (ref?.site_release as string | undefined) ?? null; id !== null;) {
    if (seen.has(id)) {
      const message = `the live history has a cycle at ${id}`;
      return void historyBroken(scan, siteReleaseKey(id as SiteReleaseId), message, new RetentionIncomplete(message));
    }
    seen.add(id);
    const isHead = seen.size === 1;
    const role: ReleaseRole = isHead
      ? { reason: 'live', why: HISTORY_RELEASE, generation }
      : { reason: 'history', why: HISTORY_RELEASE };
    const read = await chainRelease(scan, id, role);
    if (read === null) return;
    yield read.channel;
    if (!namesParent(scan, read.sr, id)) return;
    id = (read.sr.parent as string | null) ?? null;
  }
}

/** A release of the live chain; under `report`, a skipped one breaks the history there. */
async function chainRelease(scan: Scan, id: string, role: ReleaseRole) {
  const read = await releaseOrSkip(scan, id, '', role);
  if (read !== null || scan.policy.mode === 'fail-closed') return read;
  const key = siteReleaseKey(id as SiteReleaseId);
  scan.policy.report({ code: 'HISTORY_BROKEN', key, message: `the live history is broken at ${id}` });
  return null;
}

function entriesOrSkip(scan: Scan, record: Json, key: string): Iterable<ContentEntry> | null {
  try {
    return valuesOf(scan, record, key);
  } catch (error) {
    if (error instanceof Skip) return null;
    throw error;
  }
}

async function jsonOrSkip(scan: Scan, key: string): Promise<Json | null> {
  return (await readOrSkip(scan, key)).value;
}

async function readOrSkip(scan: Scan, key: string): Promise<Read> {
  try {
    return await read(scan, key);
  } catch (error) {
    if (error instanceof Skip) return { present: false, value: null };
    throw error;
  }
}

/** The current preview, with its evidence. */
async function* currentPreview(scan: Scan): AsyncIterable<RetainedChannel> {
  const current = await readOrSkip(scan, PREVIEW_KEY);
  if (!validRef(scan, current, PREVIEW_KEY)) return;
  const preview = current.value;
  if (typeof preview?.site_release !== 'string') return;
  const role: ReleaseRole = { reason: 'preview', why: 'the current preview' };
  const read = await releaseOrSkip(scan, preview.site_release, PREVIEW_PREFIX, role);
  if (read !== null) yield read.channel;
}

/** States in which an operation has written its target: from then on the target must be in the store. */
const TARGET_WRITTEN = new Set(['prepared', 'commit_pending', 'commit_unknown']);

/**
 * The release an open operation may still commit. Before its target is written (`requested`, `rebasing`), its site
 * release may be absent: then the content release it has written already, if any, is walked directly (a selected
 * preview's target holds entries kept from the base preview, which its prepared entries do not name). From
 * `prepared` on, the target and its content release must be there, or the scan is incomplete.
 */
async function* openTarget(scan: Scan, intent: PublishIntent): AsyncIterable<RetainedChannel> {
  const target = intent.target!;
  const prefix: KeyPrefix = intent.channel === 'preview' ? PREVIEW_PREFIX : '';
  const operation = intent.operation_id;
  const role: ReleaseRole = { reason: 'operation', why: 'the target of an open operation', operation };
  role.generation = target.generation ?? null;
  if (!validId(scan, target.site_release, 'site', role.why)) return;
  if (!validId(scan, target.content_release, 'content', role.why)) return;
  const written = (await jsonOrSkip(scan, siteReleaseKey(target.site_release, prefix))) !== null;
  if (written || TARGET_WRITTEN.has(intent.state)) {
    const read = await releaseOrSkip(scan, target.site_release, prefix, role);
    if (read !== null) yield read.channel;
    return;
  }
  const crKey = contentReleaseKey(target.content_release, prefix);
  const record = await jsonOrSkip(scan, crKey);
  if (record === null) return;
  const entries = entriesOrSkip(scan, record, crKey);
  if (entries === null) return;
  const facts: ChannelFacts = {
    reason: 'operation',
    siteRelease: null,
    contentRelease: target.content_release,
    prefix,
    evidence: prefix === PREVIEW_PREFIX ? target.site_release : null,
    operation,
    generation: role.generation,
  };
  yield channel(facts, entries);
}

/**
 * The entries of a snapshot. Under `report`, what holds no entry is given as it is: the reader finds it unreadable, as
 * any other entry.
 */
function snapshotEntries(scan: Scan, intent: PublishIntent): ContentEntry[] {
  const items = intent.snapshot ?? [];
  if (scan.policy.mode === 'fail-closed') return items.map((item) => item.entry);
  const given: unknown[] = Array.isArray(items) ? items : [items];
  return given.map((item) => (item as { entry?: ContentEntry } | null)?.entry as ContentEntry);
}

/** The entries an open operation prepared (its snapshot). */
function snapshotChannel(scan: Scan, intent: PublishIntent): RetainedChannel {
  const facts: ChannelFacts = {
    reason: 'operation',
    siteRelease: null,
    contentRelease: null,
    prefix: intent.channel === 'preview' ? PREVIEW_PREFIX : '',
    evidence: null,
    operation: intent.operation_id,
    generation: null,
  };
  return channel(facts, snapshotEntries(scan, intent));
}

/**
 * An open operation: the entries it prepared, the release it may commit, and for a migration the reviewed preview
 * it commits from, which stays retained even when another preview has replaced it.
 */
async function* openOperation(scan: Scan, intent: PublishIntent): AsyncIterable<RetainedChannel> {
  yield snapshotChannel(scan, intent);
  if (intent.target?.site_release) yield* openTarget(scan, intent);
  const reviewed = intent.migration?.preview ?? null;
  if (reviewed === null) return;
  const why = 'the preview a migration commits';
  const role: ReleaseRole = { reason: 'migration-preview', why, operation: intent.operation_id };
  const read = await releaseOrSkip(scan, reviewed, PREVIEW_PREFIX, role);
  if (read !== null) yield read.channel;
}

/** The channels of a site by part, for a reader that chooses their order (an inspector reads the history last). */
export interface RetainedParts {
  /** The live release, then the releases before it. */
  liveChain(): AsyncIterable<RetainedChannel>;
  preview(): AsyncIterable<RetainedChannel>;
  operation(intent: PublishIntent): AsyncIterable<RetainedChannel>;
}

/** `known`: content releases the reader has scanned already; their channels are given without entries. */
export function retainedParts(
  records: Records,
  policy: ChannelPolicy,
  known: KnownContent = NOTHING_KNOWN,
): RetainedParts {
  const scan: Scan = { records, policy, known };
  return {
    liveChain: () => liveChain(scan),
    preview: () => currentPreview(scan),
    operation: (intent) => openOperation(scan, intent),
  };
}

/**
 * Every retained channel of a site, in order: the live chain from its head, the current preview, then each open
 * operation (`open`: the site's operations in OPEN_STATES, in their order).
 */
export async function* retainedChannels(
  records: Records,
  open: Iterable<PublishIntent>,
  policy: ChannelPolicy = FAIL_CLOSED,
): AsyncIterable<RetainedChannel> {
  const parts = retainedParts(records, policy);
  yield* parts.liveChain();
  yield* parts.preview();
  for (const intent of open) yield* parts.operation(intent);
}
