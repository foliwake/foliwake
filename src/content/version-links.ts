// Links of a page with closed blocks to a place of the same page. An anchor or a section may be in one version of the
// page only, and a link to it from the text that both versions have leads nowhere in the other one. Its author is told.
// Links from other pages are not looked at: no link of a site is checked for the place it names on another page.
import type { Link, LinkReference, Nodes, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import type { Report } from './page-walk.js';
import type { SectionLayout } from './sections.js';

/** A version as its links are read: before any block of it is compiled. */
export interface LinkedVersion {
  tree: Root;
  sectionLayout: SectionLayout | null;
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The IDs a link can name: heading anchors and sections. */
function placesOf({ tree, sectionLayout }: LinkedVersion): Set<string> {
  const ids = (sectionLayout?.sections ?? []).map(({ properties }) => textOrNull(properties.id));
  visitParents(tree, 'heading', ({ data }) => {
    ids.push(textOrNull((data as { hProperties?: { id?: unknown } } | undefined)?.hProperties?.id));
  });
  return new Set(ids.filter((id) => id !== null));
}

/** The place of this very page that `url` names, or null. A query leads to the same page. */
function ownPlace(url: string, path: string | null): string | null {
  const at = url.indexOf('#');
  if (at < 0) return null;
  const [page] = url.slice(0, at).split('?', 1);
  return page === '' || page === path ? url.slice(at + 1) : null;
}

interface WrittenLink {
  node: Link | LinkReference;
  url: string;
}

function linksOf(tree: Root): WrittenLink[] {
  const definitions = new Map<string, string>();
  visitParents(tree, 'definition', ({ identifier, url }) => {
    if (!definitions.has(identifier)) definitions.set(identifier, url);
  });
  const links: WrittenLink[] = [];
  visitParents(tree, (node: Nodes) => {
    if (node.type !== 'link' && node.type !== 'linkReference') return;
    const url = node.type === 'link' ? node.url : definitions.get(node.identifier);
    if (url !== undefined) links.push({ node, url });
  });
  return links;
}

/** A page as it is written, for the links of its versions. */
interface WrittenPlaces {
  path: string | null;
  places: ReadonlySet<string>;
}

/**
 * Reports each link of a version to a place that the page, as it is written, has and that version does not. `readers`:
 * who gets the version, for the message.
 */
export function reportLostLinks(
  page: LinkedVersion & { path: string | null },
  versions: ReadonlyArray<{ version: LinkedVersion; readers: string }>,
  report: Report,
): void {
  const written = { path: page.path, places: placesOf(page) };
  for (const { version, readers } of versions) reportLostIn(version, written, readers, report);
}

function reportLostIn(version: LinkedVersion, { path, places }: WrittenPlaces, readers: string, report: Report): void {
  const shown = placesOf(version);
  for (const { node, url } of linksOf(version.tree)) {
    const place = ownPlace(url, path);
    if (place === null || !places.has(place) || shown.has(place) || !node.position) continue;
    const { line, column } = node.position.start;
    const message = `The link to \`${url}\` leads nowhere for ${readers}: \`${place}\` is in a block they do not get.`;
    const fix =
      `Move the anchor \`${place}\` to a part of the page that every reader gets, or take the link out and say ` +
      'the same in the marked block.';
    report('ACCESS_LINK_LOST', { line, column }, message, fix);
  }
}
