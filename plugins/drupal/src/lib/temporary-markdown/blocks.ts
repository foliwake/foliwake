// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// Block content as Markdown blocks: paragraphs (also loose inline content), Heading 2–4, bulleted and
// numbered lists, quotations and embedded media. Anything else is a problem naming the element.
import type { Block } from './convert-types.js';
import { checkAttributes } from './attributes.js';
import { ASCII_WS, BLOCK, HEADINGS, INLINE, reasonOf } from './elements.js';
import { attr, type ElementNode, type HtmlNode } from './html.js';
import { embedImage, hasContent } from './inline.js';
import { inlineText } from './inline-text.js';
import { renderList } from './lists.js';
import { describe, problem, warn, type Conversion } from './report.js';

/**
 * The blocks read so far, the inline nodes not yet flushed into a paragraph, and the list kind of
 * the previous block ('' when it was not a list): two lists in a row would merge in Markdown.
 */
type BlockState = { out: Block[]; run: HtmlNode[]; previousList: string };

const isVisible = (n: HtmlNode): boolean => (n.type === 'text' ? n.value.replace(ASCII_WS, '') !== '' : true);

/** Loose inline content (text and inline elements between blocks) as one paragraph. */
function flush(c: Conversion, state: BlockState, container: ElementNode | null): void {
  if (state.run.length === 0) return;
  const nodes = state.run;
  state.run = [];
  if (!nodes.some(isVisible)) return;
  const first = nodes[0] as HtmlNode;
  const text = inlineText(c, nodes, { inHeading: false });
  const element = container ? `text in ${describe(container)}` : 'text';
  if (text !== '') state.out.push({ markdown: text, line: first.line, column: first.column, element });
  state.previousList = '';
}

function paragraph(c: Conversion, el: ElementNode, state: BlockState): void {
  if (!hasContent(el)) {
    warn(c, el, '<p>', 'an empty paragraph was skipped');
    return;
  }
  const text = inlineText(c, el.children, { inHeading: false });
  if (text !== '') state.out.push({ markdown: text, line: el.line, column: el.column, element: '<p>' });
  state.previousList = '';
}

function heading(c: Conversion, el: ElementNode, state: BlockState): void {
  if (!hasContent(el)) {
    warn(c, el, describe(el), `an empty ${describe(el)} was skipped`);
    return;
  }
  const text = inlineText(c, el.children, { inHeading: true });
  const markdown = `${'#'.repeat(HEADINGS[el.name] ?? 2)} ${text}`;
  state.out.push({ markdown, line: el.line, column: el.column, element: describe(el) });
  state.previousList = '';
}

/** A list; directly after a list of the same kind it alternates the marker character. */
function list(c: Conversion, el: ElementNode, state: BlockState): void {
  const kind = el.name;
  const alternate = state.previousList === kind;
  const markdown = renderList(c, el, alternate);
  if (markdown !== null) state.out.push({ markdown, line: el.line, column: el.column, element: describe(el) });
  state.previousList = alternate ? '' : kind;
}

/** `> ` before every line of the quotation's blocks. */
const quoted = (inner: Block[]): string =>
  inner
    .map((b) => b.markdown)
    .join('\n\n')
    .split('\n')
    .map((l) => (l === '' ? '>' : `> ${l}`))
    .join('\n');

function blockquote(c: Conversion, el: ElementNode, state: BlockState): void {
  const inner = blocks(c, el.children, el);
  if (inner.length === 0) {
    warn(c, el, '<blockquote>', 'an empty quotation was skipped');
    return;
  }
  state.out.push({ markdown: quoted(inner), line: el.line, column: el.column, element: '<blockquote>' });
  state.previousList = '';
}

function drupalMedia(c: Conversion, el: ElementNode, state: BlockState): void {
  if (el.children.some((n) => n.type === 'element' || n.value.replace(ASCII_WS, '') !== '')) {
    problem(c, el, '<drupal-media>', '<drupal-media> must be empty');
    return;
  }
  const key = { kind: 'media' as const, uuid: attr(el, 'data-entity-uuid') ?? '' };
  const image = embedImage(c, el, key, attr(el, 'alt'));
  if (image !== null) state.out.push({ markdown: image, line: el.line, column: el.column, element: '<drupal-media>' });
  state.previousList = '';
}

/** One supported block element whose attributes passed. */
function renderBlock(c: Conversion, el: ElementNode, state: BlockState): void {
  switch (el.name) {
    case 'p':
      paragraph(c, el, state);
      break;
    case 'h2':
    case 'h3':
    case 'h4':
      heading(c, el, state);
      break;
    case 'ul':
    case 'ol':
      list(c, el, state);
      break;
    case 'blockquote':
      blockquote(c, el, state);
      break;
    case 'drupal-media':
      drupalMedia(c, el, state);
      break;
  }
}

/** The blocks of `children` (`container`: the element they are in, null for the body). */
export function blocks(c: Conversion, children: HtmlNode[], container: ElementNode | null): Block[] {
  const state: BlockState = { out: [], run: [], previousList: '' };
  for (const node of children) {
    if (node.type === 'text' || INLINE.has(node.name)) {
      state.run.push(node);
      continue;
    }
    flush(c, state, container);
    const el = node;
    if (!BLOCK.has(el.name)) {
      problem(c, el, describe(el), `${describe(el)} is not supported: ${reasonOf(el.name)}`);
      continue;
    }
    if (!checkAttributes(c, el)) continue;
    renderBlock(c, el, state);
  }
  flush(c, state, container);
  return state.out;
}
