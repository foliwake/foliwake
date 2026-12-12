// The HTML of a data link (page-data.ts): `<a href="…" type="application/geo+json" data-file="geojson">`, and the
// site sanitizer's allowances for it, only on pages that link data. A data link is marked on its mdast node; the
// mark travels with the node into block fields (site-block-inline.ts), which render their links themselves.
import type { Properties } from 'hast';
import type { Link, Node } from 'mdast';
import type { Options as SanitizeSchema } from 'rehype-sanitize';

import { genericHandler } from '../files/generic.js';
import { geojsonHandler } from '../files/geojson.js';
import { audioHandler } from '../files/audio.js';

/** What a checked data link carries into its HTML; null: a data link that did not pass its checks. */
export interface DataLinkMark {
  type: string;
  kind: string;
}

/** The pseudo node type block fields allow for data links (site-block-inline.ts INLINE_WITH_IMAGES). */
export const DATA_LINK = 'dataLink';

type MarkedData = { foliwakeDataLink?: DataLinkMark | null };

export function markDataLink(node: Link, mark: DataLinkMark | null): void {
  node.data = { ...(node.data ?? {}), foliwakeDataLink: mark } as Link['data'];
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
  return { type: mark.type, dataFile: mark.kind };
}

type AttributeRules = NonNullable<SanitizeSchema['attributes']>;

const HANDLERS = [geojsonHandler, audioHandler, genericHandler];
const TYPES = HANDLERS.flatMap((handler) => handler.extensions.map((extension) => handler.contentTypeOf(extension)));
const KINDS = HANDLERS.map((handler) => handler.kind);

/** The schema's attributes plus a data link's `type` and `data-file`; nothing is added without data links. */
export function withDataAllowances(attributes: AttributeRules, dataLinks: boolean): AttributeRules {
  if (!dataLinks) return attributes;
  return { ...attributes, a: [...(attributes.a ?? []), ['type', ...TYPES], ['dataFile', ...KINDS]] };
}
