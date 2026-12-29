// Links to files of the media catalog (docs/contracts/media-catalog.md §6): `[Listen](asset:voice/intro)`. Each is
// resolved like a picture, by the build's `PageAssets`, and becomes the link a data file of the page has
// (page-data.ts): the address of its stored bytes and the same attributes. This needs no `files` setting of the site:
// who may put a file into the catalog was asked when it was uploaded.
//
// They are resolved before inline references, whose kinds look like the scheme, and before blocks read their fields.
// What the page took is told afterwards, from what it became:
// - Once the blocks were read, the problems of its links are reported, but for those in a block that the code cannot
//   build, as nothing is said of the pictures in one.
// - From the finished HTML, each link that is there is recorded as a use, and only then is its file asked for. A link
//   that something swallowed is an error: its file would be published by a page that does not show it.
import type { Element, Root as HastRoot } from 'hast';
import type { Link, Root } from 'mdast';

import { DATA_FILE_TYPES } from '@foliwake/release-formats/data-files';
import type { SourcePosition } from '@foliwake/release-formats/yaml';

import { mapBounded } from '../shared/bounded.js';
import { isProblemBox } from './block-problems.js';
import { type DataLinkMark, keepAsset, markDataLink } from './data-link-html.js';
import { linkedFileName } from './file-names.js';
import { noteOnce } from './image-lookup.js';
import { nestedLinkIssue } from './markdown-field.js';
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
import { renderedCatalogLinks } from './rendered-links.js';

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

type BoundLink = ReadLink & { asset: BoundAsset };

/** What is said and recorded of the page's links as it is made. */
export interface CatalogLinks {
  /** Reports the problems of the links that the blocks left on the page. */
  reportProblems(tree: Root): void;
  /**
   * Records the files that the page's HTML links; one it should link and does not is reported. False: the page links
   * none, and nothing was looked at.
   */
  recordShown(html: HastRoot): Promise<boolean>;
}

/** How many links of one page are asked about at once. */
const AT_ONCE = 8;

/** A link that leads nowhere here: its item has a problem, or nobody could be asked about it. */
const NOWHERE = '#';

/** The content type a version is delivered with; a format that is only downloaded is a file of any type. */
const typeOf = ({ ext }: AssetVersion): string => DATA_FILE_TYPES[`.${ext}`] ?? 'application/octet-stream';

interface MarkFacts {
  version: AssetVersion;
  name: string;
  occurrence: string;
}

function markOf({ version, name, occurrence }: MarkFacts): DataLinkMark {
  const mark = { type: typeOf(version), kind: version.kind, name, occurrence };
  return version.kind === 'file' ? { ...mark, download: true } : mark;
}

const nameFor = ({ reference }: AssetPlace, { name, version }: BoundAsset): string =>
  name ?? linkedFileName(reference, version);

function rewrite({ link, place, asset }: ReadLink): void {
  keepAsset(link, place.reference);
  if (asset.kind !== 'bound') {
    markDataLink(link, null);
    link.url = NOWHERE;
    return;
  }
  const { version } = asset;
  markDataLink(link, markOf({ version, name: nameFor(place, asset), occurrence: place.occ }));
  link.url = asset.address ?? `/media/${version.sha256}.${version.ext}`;
}

/** What is wrong with a link, or cannot be told here. */
function reportOne(facts: CatalogLinkFacts, { at, asset, place }: ReadLink): void {
  if (asset.kind === 'problem') {
    facts.report(asset.code, at, asset.message, asset.fix, { asset: place.reference });
    facts.assets.checked?.(place);
  }
  if (asset.kind === 'draft') throw new Error('Generator bug: a link was given a draft of a picture');
  if (asset.kind === 'unchecked') noteOnce(facts, asset.note, { at, asset: place.reference });
}

/** A link of the page that is not in its HTML. */
function reportSwallowed({ report }: CatalogLinkFacts, { at, place }: ReadLink): void {
  report(
    'CONTENT_ASSET_NOT_LINKED',
    at,
    `The link to ${JSON.stringify(place.reference)} is not on the page: what it stands in leaves it out, such as a ` +
      'reference that is shown as a picture, or a cell beyond the columns of its table.',
    'Move the link to a place that the page shows, or remove it.',
    { asset: place.reference },
  );
}

function reportNested({ report }: CatalogLinkFacts, { at, place }: ReadLink): void {
  const { code, message, fix } = nestedLinkIssue(place.reference);
  report(code, at, message, fix, { asset: place.reference });
}

/** Records the links and asks for their files, when the HTML has them all; else reports the missing ones. */
async function recordLinks(facts: CatalogLinkFacts, links: readonly BoundLink[], html: HastRoot): Promise<void> {
  const rendered = renderedCatalogLinks(html);
  const swallowed = links.filter(({ place }) => !rendered.has(place.occ));
  const nested = links.filter(({ place }) => rendered.get(place.occ) === 'nested');
  for (const link of swallowed) reportSwallowed(facts, link);
  for (const link of nested) reportNested(facts, link);
  for (const { place } of links) facts.assets.checked?.(place);
  if (swallowed.length + nested.length > 0) return; // no page, so no file of it either
  for (const { place, at, asset } of links) facts.assetUses.add(place, at, asset).took.name = nameFor(place, asset);
  await mapBounded(links, AT_ONCE, async ({ place, asset }) => facts.assets.requireFile?.(asset, place));
}

type Range = NonNullable<Link['position']>;

/** Where the blocks stand that the code cannot build: a box with the problem is in their place. */
function boxesOf(tree: Root): Range[] {
  const isBox = (node: unknown) => isProblemBox((node as { data?: { hast?: Element } }).data?.hast);
  return tree.children.flatMap((node) => (isBox(node) && node.position ? [node.position] : []));
}

const isInside = ({ line }: SourcePosition, { start, end }: Range): boolean => start.line <= line && line <= end.line;

const isBound = (link: ReadLink): link is BoundLink => link.asset.kind === 'bound';

/** Resolves every link of the page to an item of the catalog, and gives each its address and attributes. */
export async function resolveCatalogLinks(tree: Root, facts: CatalogLinkFacts): Promise<CatalogLinks> {
  const { id: pageId, source } = facts.result;
  const read = async (link: Link): Promise<ReadLink> => {
    const at = startOf(link);
    const occ = facts.occurrences.files.get(placeKey(at));
    if (occ === undefined) throw new Error(`Generator bug: the link at ${placeKey(at)} has no occurrence`);
    const place: AssetPlace = { reference: link.url.trim(), occ, use: 'file', source, pageId };
    return { link, at, place, asset: await facts.assets.resolve(place) };
  };
  const links = await mapBounded(linksOf(tree, isAssetReference), AT_ONCE, read);
  links.forEach(rewrite);
  let expected: ReadLink[] = links;
  return {
    reportProblems(settled) {
      const boxes = boxesOf(settled);
      expected = links.filter(({ at }) => !boxes.some((box) => isInside(at, box)));
      for (const each of expected) reportOne(facts, each);
    },
    async recordShown(html) {
      const bound = expected.filter(isBound);
      if (bound.length > 0) await recordLinks(facts, bound, html);
      return bound.length > 0;
    },
  };
}
