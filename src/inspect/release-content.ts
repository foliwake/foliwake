// One content release an inspection has read: its pages, and the record as a node. Held for the selected release and
// the one it is compared with; every other release is scanned and let go (retention-scan.ts).
//
// A page is known, absent or unreadable in a release. It is absent only when every entry could be read: an entry that
// does not say whose it is may be the page that was not found. It is known only when one entry claims it, at a page
// path: of two that claim one ID nobody can say which is the page, and a key that is no page path is never repeated.
import { isNormalizedPath } from '../content/paths.js';
import {
  type Channel,
  type ContentEntry,
  type ContentReleaseId,
  channelPrefix,
  contentReleaseKey,
} from '../publish/records.js';
import { type EntryRead, readEntry } from './entry-objects.js';
import { type GraphNode, type ProblemCode, objectNode } from './graph-model.js';
import { recordTarget } from './keys.js';
import { membersOf } from './record-members.js';
import type { RecordRead } from './record-reads.js';

export interface PageOf {
  path: string;
  entry: ContentEntry;
}

/** What a release says about a page. `path`: where the one entry that names it stands, when it cannot be read. */
export type PageLookup =
  { status: 'known'; page: PageOf } | { status: 'absent' } | { status: 'unreadable'; path: string | null };

/** A content release as it was read. */
export class ReleaseContent {
  constructor(
    readonly channel: Channel,
    readonly key: string,
    private readonly size: number,
    readonly htmlContract: number,
    /** As parsed: each value passes readEntry before it is used. */
    private readonly entries: Readonly<Record<string, unknown>>,
    /** Told of everything here that cannot be used, also what nobody asked for. */
    private readonly onUnusable: () => void,
  ) {}

  recordNode(): GraphNode {
    const node = objectNode(recordTarget(this.key)!, 1, { kind: 'record' });
    return Object.assign(node, { presence: 'present', presenceBy: 'read', size: this.size });
  }

  at(path: string): EntryRead | { status: 'absent' } {
    return Object.hasOwn(this.entries, path) ? this.#read(path) : { status: 'absent' };
  }

  /** The entry at a key of the record; unreadable when the key is no page path. */
  #read(path: string): EntryRead {
    const read = readEntry(this.entries[path]);
    if (read.status === 'known' && isNormalizedPath(path)) return read;
    this.onUnusable();
    return { status: 'unreadable', pageId: read.status === 'known' ? read.entry.page_id : read.pageId };
  }

  /** Every value of the record's `entries`, one at a time, as parsed. */
  *values(): Iterable<unknown> {
    for (const path of membersOf(this.entries)) yield this.entries[path];
  }

  /**
   * The pages of `ids`, in one pass over the entries; it yields after each (runSteps). An ID that two entries claim
   * is unusable data also when nobody asked for it.
   */
  *pages(ids: ReadonlySet<string>): Generator<void, Map<string, PageLookup>> {
    const found = new Map<string, PageLookup>();
    const claimed = new Set<string>();
    let nameless = false;
    for (const path of membersOf(this.entries)) {
      const read = this.#read(path);
      const id = read.status === 'known' ? read.entry.page_id : read.pageId;
      nameless ||= id === null;
      if (id !== null) {
        const again = claimed.has(id);
        claimed.add(id);
        if (again) this.onUnusable();
        if (ids.has(id)) found.set(id, this.#claimed(path, read, again));
      }
      yield;
    }
    const notFound: PageLookup = nameless ? { status: 'unreadable', path: null } : { status: 'absent' };
    for (const id of ids) if (!found.has(id)) found.set(id, notFound);
    return found;
  }

  /** What one more entry that claims a page makes of it. `again`: another one claimed it before. */
  #claimed(path: string, read: EntryRead, again: boolean): PageLookup {
    if (again || !isNormalizedPath(path)) return { status: 'unreadable', path: null };
    return read.status === 'known'
      ? { status: 'known', page: { path, entry: read.entry } }
      : { status: 'unreadable', path };
  }
}

const PROBLEM_OF_READ = {
  missing: 'RECORD_MISSING',
  'too-large': 'RECORD_TOO_LARGE',
  invalid: 'RECORD_INVALID',
  failed: 'OBJECT_CHECK_FAILED',
} as const satisfies Record<string, ProblemCode>;

/** The node of a record that could not be used, with what is wrong with it. */
export function brokenRecordNode(read: RecordRead): GraphNode {
  const status = read.status === 'ok' ? 'invalid' : read.status;
  const node = objectNode(recordTarget(read.key)!, 1, { kind: 'record' });
  node.problems.add(PROBLEM_OF_READ[status]);
  node.presence = status === 'missing' ? 'missing' : status === 'failed' ? 'failed' : 'present';
  node.presenceBy = 'read';
  if (read.status === 'too-large' || read.status === 'ok') node.size = read.size;
  return node;
}

/** A read content release, or the node that says why there is none. */
export function releaseContentOf(
  channel: Channel,
  read: RecordRead,
  onUnusable: () => void,
): ReleaseContent | GraphNode {
  if (read.status !== 'ok') return brokenRecordNode(read);
  const value = read.value as { entries?: unknown; html_contract?: unknown } | null;
  const entries = value?.entries;
  const contract = value?.html_contract;
  if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return brokenRecordNode(read);
  if (typeof contract !== 'number') return brokenRecordNode(read);
  const pages = entries as Record<string, unknown>;
  return new ReleaseContent(channel, read.key, read.size, contract, pages, onUnusable);
}

export const contentKey = (channel: Channel, id: string): string =>
  contentReleaseKey(id as ContentReleaseId, channelPrefix(channel));
