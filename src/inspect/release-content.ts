// One content release an inspection has read: its pages, and the record as a node. Held for the selected release and
// the one it is compared with; every other release is scanned and let go (retention-scan.ts).
import {
  type Channel,
  type ContentEntry,
  type ContentReleaseId,
  channelPrefix,
  contentReleaseKey,
  entryDigest,
} from '../publish/records.js';
import { isContentEntry } from './entry-objects.js';
import { type GraphNode, type ProblemCode, objectNode } from './graph-model.js';
import { recordTarget } from './keys.js';
import type { RecordRead } from './record-reads.js';

export interface PageOf {
  path: string;
  entry: ContentEntry;
}

/** A content release as it was read. */
export class ReleaseContent {
  constructor(
    readonly channel: Channel,
    readonly key: string,
    private readonly size: number,
    private readonly htmlContract: number,
    readonly entries: Readonly<Record<string, ContentEntry>>,
  ) {}

  recordNode(): GraphNode {
    const node = objectNode(recordTarget(this.key)!, 1, { kind: 'record' });
    return Object.assign(node, { presence: 'present', presenceBy: 'read', size: this.size });
  }

  /** What is compared between two releases of a page. */
  factsOf(entry: ContentEntry): Record<string, string> {
    const facts: Record<string, string> = {
      rendering: entryDigest(entry, this.htmlContract),
      source: String(entry.source_digest),
    };
    if (entry.markdown !== undefined) facts.markdown = String(entry.markdown);
    return facts;
  }

  /** The entry at a path; null when the release has none there (or something that is not an entry). */
  at(path: string): ContentEntry | null {
    const entry: unknown = Object.hasOwn(this.entries, path) ? this.entries[path] : null;
    return isContentEntry(entry) ? entry : null;
  }

  /** The pages of `ids`, in one pass over the entries. */
  pages(ids: ReadonlySet<string>): Map<string, PageOf> {
    const found = new Map<string, PageOf>();
    for (const [path, entry] of Object.entries(this.entries)) {
      if (isContentEntry(entry) && ids.has(entry.page_id)) found.set(entry.page_id, { path, entry });
    }
    return found;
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
export function releaseContentOf(channel: Channel, read: RecordRead): ReleaseContent | GraphNode {
  if (read.status !== 'ok') return brokenRecordNode(read);
  const value = read.value as { entries?: unknown; html_contract?: unknown } | null;
  const entries = value?.entries;
  if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return brokenRecordNode(read);
  const contract = typeof value?.html_contract === 'number' ? value.html_contract : 0;
  return new ReleaseContent(channel, read.key, read.size, contract, entries as Record<string, ContentEntry>);
}

export const contentKey = (channel: Channel, id: string): string =>
  contentReleaseKey(id as ContentReleaseId, channelPrefix(channel));
