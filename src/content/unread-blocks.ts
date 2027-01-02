// Block markers that a page shows as plain text: `:::note` glued to the line above or below it, indented or inside a
// list or quote, and any block on a page without `authoring`. The page renders as before; the author gets a warning,
// because nothing else says that the block is missing. (`blocks-v1` refuses such lines itself: blocks.ts.)
import type { Nodes, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { blockOpenerOf, isBlockCloser, markerTextOf } from './block-opener.js';
import { SECTION_METADATA_BLOCK } from './pack.js';
import { blockMarkerOf } from './site-blocks.js';

/** The code of the warning. */
export const UNREAD_BLOCK = 'MARKDOWN_BLOCK_AS_TEXT';
const LINE_BREAK = /\r\n|\n|\r/;

/** A line that is written as a marker. */
interface MarkerLine {
  /** The block it opens; null: a closing `:::`. */
  name: string | null;
  /** It has a mark (access-marks.ts), which is refused where it is not read: an error says so, no warning. */
  isMarked: boolean;
  position: SourcePosition;
  /** The paragraph it is in. */
  node: Nodes;
  /** The quote, the list item or the page it is written in. */
  container: Nodes;
  /** It is a paragraph of its own at the top level: a page with blocks reads it. */
  isRead: boolean;
}

type Report = (
  code: string,
  position: SourcePosition,
  message: string,
  fix: string,
  extra: { component: string | null },
) => unknown;

/** The lines that begin inside code: ``a `code` span`` may go over several. */
function linesInCode(tree: Root): Set<number> {
  const lines = new Set<number>();
  visitParents(tree, 'inlineCode', ({ position }) => {
    if (!position) return;
    for (let line = position.start.line + 1; line <= position.end.line; line += 1) lines.add(line);
  });
  return lines;
}

function markerIn(line: string): (Pick<MarkerLine, 'name' | 'isMarked'> & { column: number }) | null {
  const marker = markerTextOf(line);
  if (marker === null) return null;
  const { text, column } = marker;
  const opener = blockOpenerOf(text);
  if (opener) return { name: opener.name, isMarked: opener.mark !== null, column };
  return isBlockCloser(text) ? { name: null, isMarked: false, column } : null;
}

/** The marker lines of the text of a page, in order. Code blocks are other nodes and are never looked at. */
function markerLines(tree: Root, text: string): MarkerLine[] {
  const lines = text.split(LINE_BREAK);
  const inCode = linesInCode(tree);
  const found: MarkerLine[] = [];
  visitParents(tree, (node, ancestors) => {
    if ((node.type !== 'paragraph' && node.type !== 'heading') || !node.position) return;
    const container = ancestors.at(-1) ?? tree;
    const isRead = ancestors.length === 1 && blockMarkerOf(node, text) !== null;
    for (let line = node.position.start.line; line <= node.position.end.line; line += 1) {
      const marker = inCode.has(line) ? null : markerIn(lines[line - 1]);
      if (marker) found.push({ ...marker, position: { line, column: marker.column }, node, container, isRead });
    }
  });
  return found;
}

/** Each closing marker with the nearest open one above it in the same quote, list item or page, if there is one. */
function closedBy(markers: readonly MarkerLine[]): Map<MarkerLine, MarkerLine> {
  const pairs = new Map<MarkerLine, MarkerLine>();
  const open: MarkerLine[] = [];
  for (const marker of markers) {
    if (marker.name !== null) open.push(marker);
    const at = marker.name === null ? open.findLastIndex(({ container }) => container === marker.container) : -1;
    if (at !== -1) pairs.set(open.splice(at, 1)[0], marker);
  }
  return pairs;
}

/** The markers plainly meant as a block: a name the site has, or one that is closed further down; and their ends. */
function meantMarkers(markers: readonly MarkerLine[], isKnown: (name: string) => boolean): MarkerLine[] {
  // The blocks a page reads are closed among themselves first: a `:::` in the prose of one does not end it.
  const read = closedBy(markers.filter(({ isRead }) => isRead));
  const inBlocks = new Set([...read].flat());
  const others = closedBy(markers.filter((marker) => !inBlocks.has(marker)));
  const isNamed = ({ name }: MarkerLine) => name !== null && (name === SECTION_METADATA_BLOCK || isKnown(name));
  const meant = new Set([...markers.filter(isNamed), ...inBlocks, ...[...others].flat()]);
  return markers.filter((marker) => meant.has(marker));
}

const shown = ({ name }: MarkerLine): string => `:::${name ?? ''}`;
const asText = (marker: MarkerLine): string => `To show it as text, write \`\\${shown(marker)}\`.`;

const AUTHORING_FIX =
  'Add `authoring: blocks-v3` to the front matter of the page, or to `site.yaml` for every page of the site.';

const BLANK_LINES_FIX =
  'Put a blank line before and after each `:::` line, at the start of the line, outside lists and quotes.';

/** On a page without `authoring`: said once, one key repairs them all. */
function reportNoAuthoring(markers: readonly MarkerLine[], report: Report): void {
  const [marker] = markers;
  const message = `\`${shown(marker)}\` is shown as text: this page has no \`authoring\`, so it reads no blocks.`;
  report(UNREAD_BLOCK, marker.position, message, `${AUTHORING_FIX} ${asText(marker)}`, { component: marker.name });
}

/** On a page with blocks: once for each paragraph that swallowed a marker. */
function reportSwallowed(markers: readonly MarkerLine[], report: Report): void {
  const seen = new Set<Nodes>();
  for (const marker of markers) {
    if (marker.isRead || seen.has(marker.node)) continue;
    seen.add(marker.node);
    const message = `\`${shown(marker)}\` is shown as text: a block marker must be a paragraph of its own.`;
    report(UNREAD_BLOCK, marker.position, message, `${BLANK_LINES_FIX} ${asText(marker)}`, { component: marker.name });
  }
}

/**
 * Warns about the blocks of a page that are shown as text. `readsBlocks`: the page has `blocks-v2` or `blocks-v3`; its
 * tree is given before the blocks are taken out of it. `isKnown`: whether the site has a block of that name.
 */
export function reportUnreadBlocks(
  tree: Root,
  text: string,
  options: { readsBlocks: boolean; isKnown: (name: string) => boolean; report: Report },
): void {
  if (!text.includes(':::')) return;
  const markers = meantMarkers(markerLines(tree, text), options.isKnown).filter(({ isMarked }) => !isMarked);
  if (markers.length === 0) return;
  if (options.readsBlocks) reportSwallowed(markers, options.report);
  else reportNoAuthoring(markers, options.report);
}
