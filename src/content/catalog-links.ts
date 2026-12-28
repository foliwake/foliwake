// Links to files of the media catalog (docs/contracts/media-catalog.md §6): `[Listen](asset:voice/intro)`. Each is
// resolved like a picture, by the build's `PageAssets`, and becomes the link a data file of the page has (page-data.ts):
// the address of its stored bytes and the same attributes. This needs no `files` setting of the site: who may put a file
// into the catalog was asked when it was uploaded.
//
// They are resolved before inline references, whose kinds look like the scheme, and before blocks read their fields. What
// a link in a block showed is known only after that: `settle` then records the uses and problems of the links the page
// has, and leaves out those in a block that the code cannot build, as nothing is recorded of the pictures in one.
import type { Element } from 'hast';
import type { Link, Root } from 'mdast';

import { DATA_FILE_TYPES } from '@foliwake/release-formats/data-files';
import type { SourcePosition } from '@foliwake/release-formats/yaml';

import { mapBounded } from '../shared/bounded.js';
import { isProblemBox } from './block-problems.js';
import { type DataLinkMark, markDataLink } from './data-link-html.js';
import { linkedFileName } from './file-names.js';
import { noteOnce } from './image-lookup.js';
import {
  type AssetAnswer,
  type AssetPlace,
  type AssetStep,
  type AssetVersion,
  type BoundAsset,
  isAssetReference,
  placeKey,
} from './page-assets.js';
import { linksOf } from './page-links.js';
import { type Report, startOf } from './page-walk.js';
import type { PageResult } from './page.js';

/** What the links of a page are resolved with. */
export interface CatalogLinkFacts extends AssetStep {
  report: Report;
  result: Pick<PageResult, 'id' | 'source'>;
}

/** One link, and what its name means here. */
interface ReadLink {
  link: Link;
  at: SourcePosition;
  place: AssetPlace;
  asset: AssetAnswer;
}

/** Records what the page's links took, once its blocks were read. */
export type SettleLinks = (tree: Root) => void;

/** How many links of one page are asked about at once. */
const AT_ONCE = 8;

/** A link that leads nowhere here: its item has a problem, or nobody could be asked about it. */
const NOWHERE = '#';

/** The content type a version is delivered with; a format that is only downloaded is a file of any type. */
const typeOf = ({ ext }: AssetVersion): string => DATA_FILE_TYPES[`.${ext}`] ?? 'application/octet-stream';

function markOf(version: AssetVersion, name: string): DataLinkMark {
  const mark = { type: typeOf(version), kind: version.kind, name };
  return version.kind === 'file' ? { ...mark, download: true } : mark;
}

const nameFor = ({ reference }: AssetPlace, { name, version }: BoundAsset): string =>
  name ?? linkedFileName(reference, version);

function rewrite({ link, place, asset }: ReadLink): void {
  if (asset.kind !== 'bound') {
    markDataLink(link, null);
    link.url = NOWHERE;
    return;
  }
  const { version } = asset;
  markDataLink(link, markOf(version, nameFor(place, asset)));
  link.url = `/media/${version.sha256}.${version.ext}`;
}

/** Records one link that the page shows. */
function settleOne(facts: CatalogLinkFacts, { at, place, asset }: ReadLink): void {
  if (asset.kind === 'problem') return void facts.report(asset.code, at, asset.message, asset.fix);
  if (asset.kind === 'draft') throw new Error('Generator bug: a link was given a draft of a picture');
  if (asset.note) noteOnce(facts, asset.note, at);
  if (asset.kind === 'bound') facts.assetUses.add(place, at, asset).took.name = nameFor(place, asset);
}

type Range = NonNullable<Link['position']>;

/** Where the blocks stand that the code cannot build: a box with the problem is in their place. */
function boxesOf(tree: Root): Range[] {
  const isBox = (node: unknown) => isProblemBox((node as { data?: { hast?: Element } }).data?.hast);
  return tree.children.flatMap((node) => (isBox(node) && node.position ? [node.position] : []));
}

const isInside = ({ line }: SourcePosition, { start, end }: Range): boolean => start.line <= line && line <= end.line;

/** Resolves every link of the page to an item of the catalog, and gives each its address and attributes. */
export async function resolveCatalogLinks(tree: Root, facts: CatalogLinkFacts): Promise<SettleLinks> {
  const { id: pageId, source } = facts.result;
  const read = async (link: Link): Promise<ReadLink> => {
    const at = startOf(link);
    const occ = facts.occurrences.files.get(placeKey(at));
    if (occ === undefined) throw new Error(`Generator bug: the link at ${placeKey(at)} has no occurrence`);
    const place: AssetPlace = { reference: link.url.trim(), occ, use: 'file', source, pageId };
    const asset = await facts.assets.resolve(place);
    if (asset.kind === 'bound') await facts.assets.requireFile?.(asset, place);
    return { link, at, place, asset };
  };
  const links = await mapBounded(linksOf(tree, isAssetReference), AT_ONCE, read);
  links.forEach(rewrite);
  return (settled) => {
    const boxes = boxesOf(settled);
    const shown = links.filter(({ at }) => !boxes.some((box) => isInside(at, box)));
    for (const each of shown) settleOne(facts, each);
  };
}
