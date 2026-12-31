// Why the drawn objects are kept: every retained channel of the site (the live release, the preview, the open
// operations, then the releases before the live one) is scanned over all its pages, and each drawn object it
// references gets the channel as a reason. An object nothing references here is "not found in what was checked", never
// "unused": the answer says how far the scan got.
//
// The channels are the publisher's own (src/publish/retained-channels.ts), read nearest first, so a budget that runs
// out costs the oldest history. A content release several site releases share is read and scanned once.
import { validRedirectManifest } from '@foliwake/release-formats/redirect-object';
import type { Channel } from '../publish/records.js';
import {
  type RetainedChannel,
  type RetainedParts,
  type RetentionProblem,
  retainedParts,
} from '../publish/retained-channels.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { redirectObjects } from './redirects.js';
import { readEntry } from './entry-objects.js';
import type { GraphNode, RetentionReason } from './graph-model.js';
import { GRAPH_SOURCES, type GraphSource } from './graph-sources.js';
import type { Latch } from './lifetimes.js';
import type { IntentsRead } from './local-reads.js';
import { type WorkMeter, metered } from './meter.js';
import { type ReleaseContent, contentKey } from './release-content.js';
import { MatchingTargetSink } from './sink.js';
import { InspectError, InspectStop, type StopReason } from './stop.js';

/** `unknown`: not reached, or (operations) there is no state database to read them from. */
export type Covered = 'covered' | 'incomplete' | 'unknown';

export type RetentionPart = 'live' | 'preview' | 'operations';

/** How far the scan got. Written while it runs, so a cut answer reports what was covered. */
export interface RetentionProgress extends Record<RetentionPart, Covered> {
  /** Why a part is not covered, when something stopped it. An unreadable record is in `problems` instead. */
  stops: Record<RetentionPart, StopReason | null>;
  /** There is no state database, so nobody can say which operations are open. */
  noDatabase: boolean;
  history: { state: 'complete' | 'partial'; releasesScanned: number; checkedTo: string | null };
  problems: RetentionProblem['code'][];
  stoppedBy: StopReason | null;
}

export const newProgress = (): RetentionProgress => ({
  live: 'unknown',
  preview: 'unknown',
  operations: 'unknown',
  stops: { live: null, preview: null, operations: null },
  noDatabase: false,
  history: { state: 'partial', releasesScanned: 0, checkedTo: null },
  problems: [],
  stoppedBy: null,
});

export interface RetentionScanOptions {
  records: Pick<Store, 'get'>;
  /** The drawn nodes. */
  nodes: ReadonlyMap<string, GraphNode>;
  intents: IntentsRead;
  /** Content releases already in memory: scanned from there, not read again. */
  parsed: readonly ReleaseContent[];
  meter: WorkMeter;
  latch: Latch;
  /** Reasons kept per node; all are counted. */
  reasonLimit: number;
  progress: RetentionProgress;
  /** Told of every problem met. */
  onUnusable: () => void;
  sources?: readonly GraphSource[];
}

/** The scan ended before everything was read. */
class ScanStopped extends Error {
  constructor(readonly reason: StopReason) {
    super(reason);
  }
}

/** Whether the request, not one of its reads, ended the scan. */
const isStop = (error: unknown): error is ScanStopped | InspectStop =>
  error instanceof ScanStopped || error instanceof InspectStop;

/** Why a failure of the scan ends it; anything unexpected is thrown on. */
function stopOf(error: unknown): StopReason {
  if (isStop(error)) return error.reason;
  if (error instanceof StoreError) return 'store-failed';
  if (error instanceof InspectError) return 'record-bytes'; // a record over the request's ceiling
  throw error;
}

function reasonOf(channel: RetainedChannel): RetentionReason {
  return {
    reason: channel.reason,
    ...(channel.siteRelease === null ? {} : { siteRelease: channel.siteRelease }),
    ...(channel.operation === null ? {} : { operation: channel.operation }),
    ...(channel.generation === null ? {} : { generation: channel.generation }),
  };
}

async function* listed(entries: Iterable<unknown>): AsyncIterable<unknown> {
  yield* entries;
}

/** What one content release references, of the drawn objects. */
interface Referenced {
  keys: ReadonlySet<string>;
  /** Whether every entry, and everything it names, could be read. */
  whole: boolean;
}

class RetentionScan {
  readonly #options: RetentionScanOptions;
  readonly #sources: readonly GraphSource[];
  readonly #byKey = new Map<string, GraphNode>();
  readonly #parsed: ReadonlyMap<string, ReleaseContent>;
  /** Per scanned content release, so one that several channels share is walked once. */
  readonly #matched = new Map<string, Referenced>();
  readonly #tables = new Map<string, Referenced>();
  readonly #drawn: ReadonlySet<string>;
  readonly #parts: RetainedParts;

  constructor(options: RetentionScanOptions) {
    this.#options = options;
    this.#sources = options.sources ?? GRAPH_SOURCES;
    for (const node of options.nodes.values()) if (node.target !== null) this.#byKey.set(node.target.key, node);
    this.#drawn = new Set(this.#byKey.keys());
    this.#parsed = new Map(options.parsed.map((content) => [content.key, content]));
    const known = (key: string) => this.#matched.has(key) || this.#parsed.has(key);
    const report = ({ code }: RetentionProblem) => this.#problem(code);
    this.#parts = retainedParts(options.records, { mode: 'report', report }, known);
  }

  #write(write: (progress: RetentionProgress) => void): void {
    this.#options.latch.write(() => write(this.#options.progress));
  }

  #problem(code: RetentionProblem['code']): void {
    this.#options.onUnusable();
    this.#write((progress) => progress.problems.push(code));
  }

  async run(): Promise<void> {
    const chain = this.#parts.liveChain()[Symbol.asyncIterator]();
    await this.#part('live', async () => void (await this.#nextRelease(chain)));
    await this.#part('preview', () => this.#channels(this.#parts.preview()));
    await this.#operations();
    const before = this.#options.progress.problems.length;
    while (await this.#nextRelease(chain));
    if (this.#options.progress.problems.length > before || this.#options.progress.live !== 'covered') return;
    this.#write((progress) => (progress.history.state = 'complete'));
  }

  /**
   * One part of the scan: covered when it met no problem. A read that fails costs its own part only; the end of the
   * request ends the scan.
   */
  async #part(part: RetentionPart, scan: () => Promise<void>): Promise<void> {
    const before = this.#options.progress.problems.length;
    try {
      await scan();
    } catch (error) {
      this.#partStopped(part, stopOf(error));
      if (isStop(error)) throw error;
      return;
    }
    const clean = this.#options.progress.problems.length === before;
    this.#write((progress) => (progress[part] = clean ? 'covered' : 'incomplete'));
  }

  #partStopped(part: RetentionPart, reason: StopReason): void {
    this.#write((progress) => {
      progress[part] = 'incomplete';
      progress.stops[part] = reason;
      if (part === 'live') progress.stoppedBy = reason; // the history hangs on the live release
    });
  }

  async #operations(): Promise<void> {
    const { intents } = this.#options;
    if (intents.status === 'unknown') return this.#write((progress) => (progress.noDatabase = true));
    await this.#part('operations', async () => {
      for (const intent of intents.intents) await this.#channels(this.#parts.operation(intent));
    });
    if (intents.status === 'incomplete') this.#partStopped('operations', intents.stoppedBy);
  }

  async #channels(channels: AsyncIterable<RetainedChannel>): Promise<void> {
    for await (const channel of channels) await this.#scan(channel);
  }

  /** The next release of the live chain; false at its end. Only one that was read whole counts as scanned. */
  async #nextRelease(chain: AsyncIterator<RetainedChannel>): Promise<boolean> {
    const next = await chain.next();
    if (next.done) return false;
    const whole = await this.#scan(next.value);
    if (!whole) return true;
    this.#write(({ history }) => {
      history.releasesScanned += 1;
      history.checkedTo = next.value.siteRelease;
    });
    return true;
  }

  /** Adds the channel as a reason to what it references; whether all of it could be read. */
  async #scan(channel: RetainedChannel): Promise<boolean> {
    const name: Channel = channel.prefix === '' ? 'live' : 'preview';
    const key = channel.contentRelease === null ? null : contentKey(name, channel.contentRelease);
    const known = key === null ? undefined : this.#matched.get(key);
    const referenced = known ?? (await this.#references(channel, name, key));
    if (key !== null) this.#matched.set(key, referenced);
    this.#options.latch.write(() => this.#addReason(channel, key, referenced.keys));
    // A table-only release shares its content ID but has independent retention reasons.
    const redirects = await this.#redirects(channel);
    this.#options.latch.write(() => this.#addReason(channel, null, redirects.keys));
    if (!referenced.whole || !redirects.whole) this.#problem('RECORD_INVALID');
    return referenced.whole && redirects.whole;
  }

  async #redirects({ prefix, redirects }: RetainedChannel): Promise<Referenced> {
    if (redirects === undefined) return { keys: new Set(), whole: true };
    if (!validRedirectManifest(redirects)) return { keys: new Set(), whole: false };
    const key = [prefix, redirects.format, redirects.digest, redirects.bytes, redirects.rows].join(':');
    const known = this.#tables.get(key);
    if (known) return known;
    const { objects, whole } = await redirectObjects(this.#options.records, prefix, redirects);
    const keys = new Set([...objects.keys()].filter((key) => this.#drawn.has(key)));
    if (whole) this.#tables.set(key, { keys, whole });
    return { keys, whole };
  }

  /** The drawn objects the channel's entries reference, over all its pages. */
  async #references(channel: RetainedChannel, name: Channel, key: string | null): Promise<Referenced> {
    const { meter } = this.#options;
    const parsed = key === null ? undefined : this.#parsed.get(key);
    const entries: AsyncIterable<unknown> = parsed === undefined ? channel.entries() : listed(parsed.values());
    const keys = new Set<string>();
    let whole = true;
    const unreadable = () => void (whole = false);
    const sink = new MatchingTargetSink(this.#drawn, meter, (ref) => keys.add(ref.key), unreadable);
    for await (const value of metered(entries, meter)) {
      const read = readEntry(value);
      if (read.status === 'unreadable') unreadable();
      else for (const source of this.#sources) await source.referencesOf?.(read.entry, name, sink);
    }
    if (meter.stoppedBy !== null) throw new ScanStopped(meter.stoppedBy);
    return { keys, whole };
  }

  #addReason(channel: RetainedChannel, key: string | null, referenced: ReadonlySet<string>): void {
    const keys = key === null ? referenced : new Set([...referenced, key]);
    const { reason } = channel;
    for (const each of keys) {
      const node = this.#byKey.get(each);
      if (node === undefined) continue;
      node.reasonCounts[reason] = (node.reasonCounts[reason] ?? 0) + 1;
      if (node.reasons.length < this.#options.reasonLimit) node.reasons.push(reasonOf(channel));
    }
  }
}

/** Scans the retained channels until all are read or the request stops; `progress` says how far it got. */
export async function scanRetention(options: RetentionScanOptions): Promise<void> {
  try {
    await new RetentionScan(options).run();
  } catch (error) {
    const reason = stopOf(error);
    options.latch.write(() => (options.progress.stoppedBy = reason));
  }
}
