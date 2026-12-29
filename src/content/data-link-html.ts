// The HTML of a data link (page-data.ts):
// `<a href="…" type="application/geo+json" data-file="geojson" data-file-name="troops.geojson">`, and the site
// sanitizer's allowances for it, only on pages that link data. A link to a file of the media catalog (catalog-links.ts)
// is one too; a file of the catalog that is only downloaded has `download` beside. A data link is marked on its mdast
// node; the mark travels with the node into block fields (site-block-inline.ts), which render their links themselves.
import type { Properties } from 'hast';
import type { Link, Node } from 'mdast';
import type { Options as SanitizeSchema } from 'rehype-sanitize';

import { DATA_KINDS } from '../files/kinds.js';
import { aboutAsset } from './urls.js';

/** What a checked data link carries into its HTML; null: a data link that did not pass its checks. */
export interface DataLinkMark {
  type: string;
  kind: string;
  /** The source file's base name: the same in dev and in a release, where the address is a hash. */
  name: string;
  /** The browser saves the file under its name instead of opening it. */
  download?: true;
  /** A link to a file of the media catalog: which one of the page it is (`body:file:<n>`), never in the HTML. */
  occurrence?: string;
}

/** The pseudo node type block fields allow for data links (site-block-inline.ts INLINE_WITH_IMAGES). */
export const DATA_LINK = 'dataLink';

type MarkedData = { foliwakeDataLink?: DataLinkMark | null; foliwakeAsset?: string };

export function markDataLink(node: Link, mark: DataLinkMark | null): void {
  node.data = { ...(node.data ?? {}), foliwakeDataLink: mark } as Link['data'];
}

/** Keeps the reference to an item of the media catalog that a link was written with, before it gets an address. */
export function keepAsset(node: Link, reference: string): void {
  node.data = { ...(node.data ?? {}), foliwakeAsset: reference } as Link['data'];
}

/** What a diagnostic about a link is given (DiagnosticInput `asset`): the item it names, or would name. */
export function aboutLink(node: Link): { asset?: string } {
  const kept = (node.data as MarkedData | undefined)?.foliwakeAsset;
  return kept === undefined ? aboutAsset(node.url) : { asset: kept };
}

/** The mark of a node: undefined when it is no data link at all. */
export function dataLinkMark(node: Node): DataLinkMark | null | undefined {
  if (node.type !== 'link') return undefined;
  return (node.data as MarkedData | undefined)?.foliwakeDataLink;
}

export function isDataLinkNode(node: Node): boolean {
  return dataLinkMark(node) !== undefined;
}

/** The extra attributes of a link's `<a>`: none unless it is a checked data link. */
export function dataLinkProperties(node: Link): Properties {
  const mark = dataLinkMark(node);
  if (!mark) return {};
  const { type, kind, name } = mark;
  return { type, dataFile: kind, dataFileName: name, ...(mark.download ? { download: name } : {}) };
}

type AttributeRules = NonNullable<SanitizeSchema['attributes']>;

/** A file of the media catalog of any type, which is no data file of a page. */
const DOWNLOAD = { kind: 'file', type: 'application/octet-stream' };
const TYPES = [...DATA_KINDS.flatMap((kind) => kind.formats.map((format) => format.contentType)), DOWNLOAD.type];
const KINDS = [...DATA_KINDS.map((kind) => kind.id), DOWNLOAD.kind];
/** A base name, never a path; no control characters, like the path rules (local-path.ts CONTROL). */
// eslint-disable-next-line no-control-regex
const FILE_NAME = /^[^/\\\u0000-\u001f\u007f-\u009f]+$/;

/** The schema's attributes plus those of a data link (dataLinkProperties); nothing is added without data links. */
export function withDataAllowances(attributes: AttributeRules, dataLinks: boolean): AttributeRules {
  if (!dataLinks) return attributes;
  const dataLink: AttributeRules[string] = [
    ['type', ...TYPES],
    ['dataFile', ...KINDS],
    ['dataFileName', FILE_NAME],
    ['download', FILE_NAME],
  ];
  return { ...attributes, a: [...(attributes.a ?? []), ...dataLink] };
}
