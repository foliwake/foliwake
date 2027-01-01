// The texts of a page as their author wrote them, for the search for marks of closed blocks (access-signs.ts). A
// Markdown file is one text. A page that its source made of a document is many: each paragraph, heading and cell,
// without the backslashes and the emphasis that the source wrote around its words.
import type { Code, Nodes, Root } from 'mdast';
import { SKIP, visitParents } from 'unist-util-visit-parents';
import type { SourcePosition } from '@foliwake/release-formats/yaml';

/** A part of a text, by its offsets. */
export interface Span {
  start: number;
  end: number;
}

export interface WrittenText {
  text: string;
  /** What the page shows as code, and the front matter, in their order. */
  code: readonly Span[];
  /** Where all of it stands in the page; null: it is the page's own source. */
  position: SourcePosition | null;
}

/** A ```component fence is no code: the page shows what it describes. */
const isComponent = ({ lang }: Code): boolean => lang?.toLowerCase() === 'component';

const isCode = (node: Nodes): boolean =>
  node.type === 'inlineCode' || node.type === 'yaml' || (node.type === 'code' && !isComponent(node));

/** The source of a Markdown page. */
export function sourceText(tree: Root, text: string): WrittenText {
  const code: Span[] = [];
  visitParents(tree, (node: Nodes) => {
    if (!isCode(node)) return;
    const [start, end] = [node.position?.start.offset, node.position?.end.offset];
    if (start !== undefined && end !== undefined) code.push({ start, end });
  });
  return { text, code, position: null };
}

function textOfLeaf(node: Nodes): string {
  if (node.type === 'break') return '\n';
  if ('value' in node) return node.value;
  return 'alt' in node ? (node.alt ?? '') : '';
}

function textBelow(node: Nodes): Omit<WrittenText, 'position'> {
  const code: Span[] = [];
  let text = '';
  visitParents(node, (each: Nodes) => {
    const start = text.length;
    text += textOfLeaf(each);
    if (isCode(each)) code.push({ start, end: text.length });
  });
  return { text, code };
}

const HOLDS_TEXT = new Set<Nodes['type']>(['paragraph', 'heading', 'tableCell', 'code', 'html', 'yaml']);

/** The texts of a page that its source made of a document. */
export function documentTexts(tree: Root): WrittenText[] {
  const texts: WrittenText[] = [];
  visitParents(tree, (node: Nodes) => {
    if (!HOLDS_TEXT.has(node.type)) return undefined;
    const { line = 1, column = 1 } = node.position?.start ?? {};
    texts.push({ ...textBelow(node), position: { line, column } });
    return SKIP;
  });
  return texts;
}
