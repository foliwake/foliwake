// Why the drawn objects are kept: every retained channel of the site (the live release, the preview, the open
// operations, then the releases before the live one) is scanned over all its pages, and each drawn object it
// references gets the channel as a reason. An object nothing references here is "not found in what was checked", never
// "unused": the answer says how far the scan got.
//
// The channels are the publisher's own (src/publish/retained-channels.ts), read nearest first, so a budget that runs
// out costs the oldest history. A content release several site releases share is read and scanned once.
import type { Channel, ContentEntry } from '../publish/records.js';
import {
  type RetainedChannel,
  type RetainedParts,
  type RetentionProblem,
  retainedParts,
} from '../publish/retained-channels.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { isContentEntry } from './entry-objects.js';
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

/** How far the scan got. Written while it runs, so a cut answer reports what was covered. */
export interface RetentionProgress {
  live: Covered;
  preview: Covered;
  operations: Covered;
  history: { state: 'complete' | 'partial'; releasesScanned: number; checkedTo: string | null };
  problems: RetentionProblem['code'][];
  stoppedBy: StopReason | null;
}

export const newProgress = (): RetentionProgress => ({
  live: 'unknown',
  preview: 'unknown',
  operations: 'unknown',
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
  sources?: readonly GraphSource[];
}

/** The scan ended before everything was read. */
class ScanStopped extends Error {
  constructor(readonly reason: StopReason) {
    super(reason);
  }
}

/** Why a failure of the scan ends it; anything unexpected is thrown on. */
function stopOf(error: unknown): StopReason {
  if (error instanceof ScanStopped || error instanceof InspectStop) return error.reason;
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

async function* listed(entries: Iterable<ContentEntry>): AsyncIterable<ContentEntry> {
  yield* entries;
}

class RetentionScan {
  readonly #options: RetentionScanOptions;
  readonly #sources: readonly GraphSource[];
  readonly #byKey = new Map<string, GraphNode>();
  readonly #parsed: ReadonlyMap<string, ReleaseContent>;
  /** Per scanned content release: the drawn objects it references. */
  readonly #matched = new Map<string, ReadonlySet<string>>();
  readonly #parts: RetainedParts;

  constructor(options: RetentionScanOptions) {
    this.#options = options;
    this.#sources = options.sources ?? GRAPH_SOURCES;
    for (const node of options.nodes.values()) if (node.target !== null) this.#byKey.set(node.target.key, node);
    this.#parsed = new Map(options.parsed.map((content) => [content.key, content]));
    const known = (key: string) => this.#matched.has(key) || this.#parsed.has(key);
    const report = ({ code }: RetentionProblem) => this.#write((progress) => progress.problems.push(code));
    this.#parts = retainedParts(options.records, { mode: 'report', report }, known);
  }

  #write(write: (progress: RetentionProgress) => void): void {
    this.#options.latch.write(() => write(this.#options.progress));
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

  /** One part of the scan: covered when it met no problem. */
  async #part(part: 'live' | 'preview' | 'operations', scan: () => Promise<void>): Promise<void> {
    const before = this.#options.progress.problems.length;
    await scan();
    const clean = this.#options.progress.problems.length === before;
    this.#write((progress) => (progress[part] = clean ? 'covered' : 'incomplete'));
  }

  async #operations(): Promise<void> {
    const { intents } = this.#options;
    if (intents.status === 'unknown') return;
    await this.#part('operations', async () => {
      for (const intent of intents.intents) await this.#channels(this.#parts.operation(intent));
    });
    if (intents.status === 'incomplete') this.#write((progress) => (progress.operations = 'incomplete'));
  }

  async #channels(channels: AsyncIterable<RetainedChannel>): Promise<void> {
    for await (const channel of channels) await this.#scan(channel);
  }

  /** The next release of the live chain; false at its end. */
  async #nextRelease(chain: AsyncIterator<RetainedChannel>): Promise<boolean> {
    const next = await chain.next();
    if (next.done) return false;
    await this.#scan(next.value);
    this.#write(({ history }) => {
      history.releasesScanned += 1;
      history.checkedTo = next.value.siteRelease;
    });
    return true;
  }

  async #scan(channel: RetainedChannel): Promise<void> {
    const name: Channel = channel.prefix === '' ? 'live' : 'preview';
    const key = channel.contentRelease === null ? null : contentKey(name, channel.contentRelease);
    const referenced =
      (key === null ? undefined : this.#matched.get(key)) ?? (await this.#references(channel, name, key));
    if (key !== null) this.#matched.set(key, referenced);
    this.#options.latch.write(() => this.#addReason(channel, key, referenced));
  }

  /** The drawn objects the channel's entries reference, over all its pages. */
  async #references(channel: RetainedChannel, name: Channel, key: string | null): Promise<ReadonlySet<string>> {
    const { meter } = this.#options;
    const parsed = key === null ? undefined : this.#parsed.get(key);
    const entries = parsed === undefined ? channel.entries() : listed(Object.values(parsed.entries));
    const found = new Set<string>();
    const sink = new MatchingTargetSink(new Set(this.#byKey.keys()), meter, (ref) => found.add(ref.key));
    for await (const entry of metered(entries, meter)) {
      if (!isContentEntry(entry)) continue;
      for (const source of this.#sources) await source.referencesOf?.(entry, name, sink);
    }
    if (meter.stoppedBy !== null) throw new ScanStopped(meter.stoppedBy);
    return found;
  }

  #addReason(channel: RetainedChannel, key: string | null, referenced: ReadonlySet<string>): void {
    const keys = key === null ? referenced : new Set([...referenced, key]);
    for (const each of keys) {
      const node = this.#byKey.get(each);
      if (node === undefined) continue;
      node.reasonCount += 1;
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
