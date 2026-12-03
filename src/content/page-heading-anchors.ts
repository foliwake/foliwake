// Heading anchors `## Title {#id}` (moved out of content/page.ts).
import type { Heading, Nodes, Root, Text } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import type { HeadingAnchor } from './sections.js';
import { OPTION_ID_PATTERN } from './schemas.js';

type Report = (code: string, position: SourcePosition, message: string, fix?: string | null) => unknown;

function startOf(node: Nodes): SourcePosition {
  if (!node.position) throw new TypeError('processPage: the parser gave a node without a position');
  return { line: node.position.start.line, column: node.position.start.column };
}

// `## Title {#id}` (blocks-v2): a heading whose SOURCE line ends with a space or tab,
// then `{#id}` (optional trailing blanks) gets `id` and loses the suffix. Recognised in
// the source, never in decoded text: `\{#id}`, `{\#id}`, `&#123;#id}`, a suffix glued
// to emphasis or code (`**Title**{#id}`) and one inside emphasis or inline code stay text.
// Setext headings and ATX closing `#`s are fine (the suffix ends the heading's content).
// IDs follow the answer-ID grammar (a letter, then up to 63 letters, digits, `_`, `-`) and
// are unique on the page; answer IDs (`data-option-id`) are a separate, per-question namespace.
const HEADING_ID_SOURCE = /[ \t]\{#([^{}]*)\}[ \t]*$/;
// The lookbehind starts the blanks only where a run of them starts: without it the engine retries the run
// from each of its blanks, quadratic in its length (a heading of 80 000 spaces took seconds). Same matches.
export const HEADING_ID_TEXT = /(?<![ \t])[ \t]*\{#([^{}]*)\}[ \t]*$/;

const FIXES = {
  invalid:
    'A heading ID starts with a letter and has only letters, digits, `_` and `-` (at most 64), ' +
    'e.g. `## Title {#T1-cycle}`.',
  duplicate: 'Give every heading on the page its own ID.',
  empty: 'Write the heading text before `{#…}`.',
};

/** A heading's `{#id}` suffix: the ID, the text node that ends with it, and where the suffix starts there. */
interface AnchorSuffix {
  id: string;
  last: Text;
  index: number;
}

function anchorSuffix(node: Heading, text: string): AnchorSuffix | null {
  // The heading's content in the source: up to the end of its last child, so a Setext
  // underline or ATX closing hashes are not part of it.
  const last = node.children[node.children.length - 1];
  const start = node.position?.start.offset;
  const end = last?.position?.end.offset;
  if (start === undefined || end === undefined) return null;
  const source = HEADING_ID_SOURCE.exec(text.slice(start, end));
  if (!source) return null;
  // The same suffix must end the heading's last text node (then it is not inside code or emphasis).
  if (last.type !== 'text') return null;
  const decoded = HEADING_ID_TEXT.exec(last.value);
  if (!decoded || decoded[1] !== source[1]) return null;
  return { id: source[1], last, index: decoded.index };
}

export function headingAnchors(tree: Root, text: string, report: Report): HeadingAnchor[] {
  const seen = new Map<string, SourcePosition>();
  visitParents(tree, 'heading', (node: Heading) => {
    const suffix = anchorSuffix(node, text);
    if (!suffix) return;
    const { id, last } = suffix;
    const at = startOf(node);
    if (!OPTION_ID_PATTERN.test(id)) {
      report('CONTENT_HEADING_ID_INVALID', at, `Invalid heading ID ${JSON.stringify(id)}.`, FIXES.invalid);
      return;
    }
    const first = seen.get(id);
    if (first) {
      const message = `The heading ID "${id}" is already used on line ${first.line}.`;
      report('CONTENT_HEADING_ID_DUPLICATE', at, message, FIXES.duplicate);
      return;
    }
    seen.set(id, at);
    last.value = last.value.slice(0, suffix.index);
    const empty = node.children.every((child) => child.type === 'text' && child.value.trim() === '');
    if (empty) {
      report('CONTENT_HEADING_EMPTY', at, `The heading has only an ID ("${id}") and no text.`, FIXES.empty);
      return;
    }
    node.data = { ...(node.data ?? {}), hProperties: { ...(node.data?.hProperties ?? {}), id } };
  });
  return [...seen].map(([id, position]) => ({ id, position }));
}
