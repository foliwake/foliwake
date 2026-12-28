// The links of a page by their address, for the steps that give some of them another meaning before blocks are read:
// data files (page-data.ts) and files of the media catalog (catalog-links.ts).
import type { Definition, Link, LinkReference, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';

import { definitionsOf } from './page-image-references.js';
import { retype } from './page-walk.js';

/** The links whose address is wanted, reference links resolved in place (as page-walk.ts resolves them). */
export function linksOf(tree: Root, isWanted: (url: string) => boolean): Link[] {
  const definitions = definitionsOf(tree);
  const links: Link[] = [];
  visitParents(tree, (node) => {
    if (node.type === 'linkReference') {
      const definition = definitions.get(node.identifier);
      if (definition && isWanted(definition.url)) links.push(resolvedLink(node, definition));
    } else if (node.type === 'link' && isWanted(node.url)) {
      links.push(node);
    }
  });
  return links;
}

function resolvedLink(node: LinkReference, definition: Definition): Link {
  return retype(node, { type: 'link', url: definition.url, title: definition.title ?? null }) as unknown as Link;
}
