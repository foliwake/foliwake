// The words for pictures of the media catalog in the storage graph: what a release bound (the version, the reference as
// it was written), what is wrong with its private files, and apart from both what the catalog says today. Pure:
// test/admin-ui/drawn-graph-items.test.js.
import type { GraphItem, StorageGraph } from '../../api/storage-graph-types';
import type { Card } from './drawn-graph';

const SCHEME = 'asset:';

/** The picture as the page names it, `signals/arm-left`; its ID when the uses record did not tell. */
export function itemTitle({ id }: GraphItem, references: readonly string[] = []): string {
  const path = references.find((reference) => !reference.startsWith(`${SCHEME}~`));
  return path === undefined ? id : path.trim().slice(SCHEME.length);
}

export const itemOverline = ({ version }: GraphItem): string => `Catalog picture · version ${version}`;

const VISITORS = 'Visitors still see the page with its stored copies';
const PREVIEW_FIRST = 'but the page cannot be published again until it is previewed anew.';

/** What a new preview needs first; nothing when another version is current now, since a preview takes that one. */
function beforePreview({ version, now }: GraphItem): string {
  if (now !== undefined && now.version !== version) return '';
  const when = now === undefined ? 'If this is still the current version,' : 'This is the current version, so';
  return ` ${when} replace the picture on the Media page first.`;
}

const OF_ORIGINAL: Record<string, string> = {
  OBJECT_MISSING: 'The private original of this version is not in the storage.',
  OBJECT_SIZE_DIFFERS: 'The storage holds a file of another size in the place of the private original.',
};

const OF_USES: Record<string, string> = {
  RECORD_MISSING: 'The record of the catalog pictures this page uses is not in the storage.',
  RECORD_INVALID: 'The record of the catalog pictures this page uses is damaged.',
};

/** What a problem means for a catalog picture or its uses record; null: nothing of its own to say. */
export function itemProblemText({ kind, members }: Card, code: string): string | null {
  const { item } = members[0]!;
  if (item !== undefined && OF_ORIGINAL[code] !== undefined) {
    return `${OF_ORIGINAL[code]} ${VISITORS}, ${PREVIEW_FIRST}${beforePreview(item)}`;
  }
  return kind === 'asset-uses' && OF_USES[code] !== undefined
    ? `${OF_USES[code]} ${VISITORS}, ${PREVIEW_FIRST}`
    : null;
}

const versionsOf = (nodes: StorageGraph['nodes'], id: string): number[] =>
  nodes.flatMap(({ item }) => (item?.id === id ? [item.version] : [])).sort((a, b) => a - b);

const listOf = (versions: readonly number[]): string =>
  `${versions.length === 1 ? 'version' : 'versions'} ${versions.join(' and ')}`;

/** For a version that came or went: which other version of the same picture stands on the other side. */
export function versionChange({ members, change }: Card, { nodes, diff }: StorageGraph): string | null {
  const { item } = members[0]!;
  if (item === undefined || diff === undefined) return null;
  const others = versionsOf(change === 'removed' ? nodes : diff.baseNodes, item.id);
  if (others.length === 0) return null;
  return change === 'removed'
    ? `Used here now: ${listOf(others)} of this picture.`
    : `Used here before: ${listOf(others)} of this picture.`;
}

/** What the catalog says today, in one line; `items` of the graph without `now` are not in it, or not for this person. */
export function nowText(item: GraphItem, state: 'read' | 'unread' | 'not-allowed' | undefined): string {
  if (state === 'not-allowed') return 'Your role does not show the media catalog.';
  if (state !== 'read') return 'The media catalog could not be read in time. The graph does not depend on it.';
  if (item.now === undefined) return 'The catalog does not show this picture.';
  if (item.now.version === item.version) return 'This version is the current one.';
  return `Version ${item.now.version} is current; a new preview takes that one.`;
}
