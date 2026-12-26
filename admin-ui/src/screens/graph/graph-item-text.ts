// The words for pictures of the media catalog in the storage graph: what a release bound (the version, the reference as
// it was written), what is wrong with its private files, and apart from both what the catalog says today. Pure:
// test/admin-ui/drawn-graph-items.test.js.
import type { GraphItem, GraphNode, StorageGraph } from '../../api/storage-graph-types';
import type { Card } from './drawn-graph';

const SCHEME = 'asset:';

/** The picture as the page names it, `signals/arm-left`; its ID when the uses record did not tell. */
export function itemTitle({ id }: GraphItem, references: readonly string[] = []): string {
  const path = references.find((reference) => !reference.startsWith(`${SCHEME}~`));
  return path === undefined ? id : path.trim().slice(SCHEME.length);
}

export const itemOverline = ({ version }: GraphItem): string => `Catalog picture · version ${version}`;

const OF_ORIGINAL: Record<string, string> = {
  OBJECT_MISSING: 'The private original is not in the storage.',
  OBJECT_SIZE_DIFFERS: 'The storage holds a file of another size in the place of the private original.',
};

const OF_USES: Record<string, string> = {
  RECORD_MISSING: 'The record of the catalog pictures used here is not in the storage.',
  RECORD_INVALID: 'The record of the catalog pictures used here is damaged.',
};

/** What a problem is for a catalog picture or its uses record; null: nothing of its own to say. */
export function itemProblemText({ kind }: Card, code: string): string | null {
  if (kind === 'item') return OF_ORIGINAL[code] ?? null;
  return kind === 'asset-uses' ? (OF_USES[code] ?? null) : null;
}

/** The stored image copies of the pages a card is used by; it is never said which come from the picture. */
function copiesText({ pages }: Card, { nodes, edges }: StorageGraph): string[] {
  const used = new Set(edges.filter(({ from }) => pages.some((page) => from === `entry:${page}`)).map(({ to }) => to));
  const copies = nodes.filter(({ id, roles }) => used.has(id) && roles?.includes('image-copy'));
  if (copies.length === 0) return [];
  return copies.every(({ presence }) => presence === 'present')
    ? ['The stored image copies in this release are present.']
    : ['Not every stored image copy in this release was found.'];
}

/** What cannot be used of a card: broken private files, which a publication from a preview needs. */
const brokenOf = ({ members }: Card): GraphNode[] =>
  members.filter(({ key, presence, problems = [] }) => {
    return key !== undefined && (presence === 'missing' || (presence === 'present' && problems.length > 0));
  });

/** Of a broken version that is current now: a new preview would take the same file again. */
function replaceFirst({ kind, members }: Card): string[] {
  if (kind !== 'item') return [];
  const items = members.flatMap(({ item }) => (item === undefined ? [] : [item]));
  if (items.some(({ now, version }) => now?.version === version)) {
    return ['It is the current version, so replace the picture on the Media page first.'];
  }
  const isUnknown = items.some(({ now }) => now === undefined);
  return isUnknown ? ['If it is still the current version, replace the picture on the Media page first.'] : [];
}

/**
 * What a broken private file means, as far as this graph knows. A new preview is needed only when the present release
 * is shown and the present preview uses the very file; about an earlier release nothing follows.
 */
export function itemConsequences(card: Card, graph: StorageGraph): string[] {
  const broken = brokenOf(card);
  if (!['item', 'asset-uses'].includes(card.kind) || card.change === 'removed' || broken.length === 0) return [];
  const isPresent = graph.channel === 'preview' || graph.release?.current === true;
  const inPreview = broken.some(({ referencedBy }) => (referencedBy?.counts.preview ?? 0) > 0);
  const copies = copiesText(card, graph);
  if (!isPresent || !(graph.channel === 'preview' || inPreview)) return copies;
  const needed = 'The current preview uses it, so the pages that use it cannot be published before a new preview.';
  return [...copies, needed, ...replaceFirst(card)];
}

const numbersOf = (nodes: StorageGraph['nodes'], id: string): number[] =>
  nodes.flatMap(({ item }) => (item?.id === id ? [item.version] : [])).sort((a, b) => a - b);

const listOf = (versions: readonly number[]): string =>
  `${versions.length === 1 ? 'version' : 'versions'} ${versions.join(' and ')}`;

/** For a version that came or went: which other version of the same picture stands on the other side. */
export function versionChange({ members, change }: Card, { nodes, diff }: StorageGraph): string | null {
  const items = members.flatMap(({ item }) => (item === undefined ? [] : [item]));
  const [item] = items;
  if (item === undefined || items.length > 1 || diff === undefined) return null;
  const others = numbersOf(change === 'removed' ? nodes : diff.baseNodes, item.id);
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
