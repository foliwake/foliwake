// Site blocks (`authoring: blocks-v2`): `:::name [word]` … `:::`
// read against the site's block pack (pack.ts) and rendered as named-field
// HTML. Fields: `list`, `text`, `heading`, `choices`, `quote` and `image` (a
// paragraph that is one image, `![alt](path "caption")`: rendered as a
// <figure> the page fills once the image is checked and described — page.ts,
// the same path as body images). Inline content: text, bold, italic, code,
// inline references and, outside heading fields, images inside text (an empty
// <img> the page fills the same way); links later. Markers follow blocks-v1
// (root-level paragraphs at column 1), without its full line audit.

import type { Element, ElementContent } from 'hast';
import type { Blockquote, Heading, Image, List, Nodes, Paragraph, PhrasingContent, Root, RootContent } from 'mdast';
import { problemBox } from './block-problems.js';
import { type BlockPack, type PackBlock, type PackField, START, type TokenClass, isAccepting, stepStates } from './pack.js';
import { BLOCK_ROOT_TAG } from './render.js';
import { type RenderedAnswers, warnVariantAnswers, wordOk } from './block-variants.js';
import { INLINE, INLINE_WITH_IMAGES, isBlank, phrasingWithImages } from './site-block-inline.js';
import { findForeign, foreignProblem } from './site-block-inline.js';
import { OPTION_ID_PATTERN } from './schemas.js';
import type { SourcePosition } from '@foliwake/release-formats/yaml';

const OPENER = /^:::([a-z][a-z0-9-]*)(?:[ \t]+(\S+))?[ \t]*$/;
const CLOSER = /^:::[ \t]*$/;
const SUPPORTED: ReadonlySet<PackField['type']> = new Set(['list', 'text', 'heading', 'choices', 'quote', 'image']);
const TASK_MARKER = /^\[([ xX])\] /;
// A stable answer ID at the end of an answer: ` {#a2}` after a space or a line break;
// an escaped `\{#a2}` or a glued `b{#b}` stays text; anything between the braces is the ID.
const OPTION_ID_SUFFIX = /(?:^|\s)\{#([^{}]*)\}[ \t]*$/;

export interface SiteBlockIssue {
  code: string;
  position: SourcePosition;
  component: string | null;
  field: string | null;
  message: string;
  fix: string | null;
}

/** One `:::name` opening marker of a page. */
export interface SiteBlockUse {
  name: string;
  position: SourcePosition;
}

/**
 * An image of a prepared block, already in the block's hast and still empty: page.ts
 * checks and describes `image` like a body image, then fills `element`. `figure`: an
 * image field's <figure> (with its data-field, if any), filled with the <img> and the
 * caption; `inline`: an image inside a field's text, an <img> given its properties.
 */
export interface SiteBlockImage {
  kind: 'figure' | 'inline';
  element: Element;
  image: Image;
  component: string;
  field: string;
}

/** The prepared block: page.ts renders `hast` in place of the markers and owned children. */
export interface SiteBlockNode {
  type: 'componentFence';
  data: { hast: Element };
  position?: Nodes['position'];
}

function startOf(node: Nodes): SourcePosition {
  if (!node.position) throw new TypeError('site blocks: the parser gave a node without a position');
  return { line: node.position.start.line, column: node.position.start.column };
}

function sourceOf(node: Nodes, text: string): string {
  const { start, end } = node.position ?? {};
  if (start?.offset === undefined || end?.offset === undefined) throw new TypeError('site blocks: a node without offsets');
  return text.slice(start.offset, end.offset);
}

/** A `:::` marker: a root-level paragraph at column 1, recognised from its source. */
export type BlockMarker = { kind: 'open'; name: string; word: string } | { kind: 'close' };

/** The block marker `node` is, or null. Call on root children only. */
export function blockMarkerOf(node: Nodes, text: string): BlockMarker | null {
  if (node.type !== 'paragraph' || startOf(node).column !== 1) return null;
  const source = sourceOf(node, text);
  const opener = OPENER.exec(source);
  if (opener) return { kind: 'open', name: opener[1], word: opener[2] ?? '' };
  return CLOSER.test(source) ? { kind: 'close' } : null;
}

type Token = { cls: TokenClass | null; node: RootContent };

/** The token class of one owned child, or null when no field type reads it (§4.3). */
function classify(node: RootContent, text: string): TokenClass | null {
  switch (node.type) {
    case 'heading':
      return node.depth >= 2 && node.depth <= 4 && sourceOf(node, text).startsWith('#') ? (`h${node.depth}` as TokenClass) : null;
    case 'paragraph': {
      const parts = node.children.filter((c) => !(c.type === 'text' && c.value.trim() === ''));
      if (parts.length === 1 && parts[0].type === 'image') return 'image';
      // An image with text around it is text: the field's inline check admits it (not in a heading).
      return parts.some((c) => c.type === 'imageReference') ? null : 'paragraph';
    }
    case 'blockquote':
      return node.children.every((c) => c.type === 'paragraph') ? 'quote' : null;
    case 'list': {
      if (node.ordered || node.spread) return null;
      // CommonMark without the task-list extension: `[x] ` is the start of the item's text.
      const tasks = node.children.map((item) => {
        const first = item.children[0];
        return first?.type === 'paragraph' && TASK_MARKER.test(sourceOf(first, text));
      });
      if (tasks.every(Boolean)) return 'tasks';
      return tasks.some(Boolean) ? null : 'bullets';
    }
    default:
      return null;
  }
}

/**
 * Replaces each `:::name` … `:::` range of root children by a prepared node.
 * Returns the names of the blocks used and every issue; with an issue in a
 * block, that block is not prepared (the page is an error and is not rendered).
 */
export function extractSiteBlocks(tree: Root, text: string, pack: BlockPack, soft = false): { names: string[]; uses: SiteBlockUse[]; issues: SiteBlockIssue[]; images: SiteBlockImage[] } {
  const issues: SiteBlockIssue[] = [];
  const names: string[] = [];
  const uses: SiteBlockUse[] = [];
  const images: SiteBlockImage[] = [];
  const issue = (code: string, at: Nodes | SourcePosition, component: string | null, field: string | null, message: string, fix: string | null = null): void => {
    issues.push({ code, position: 'type' in at ? startOf(at) : at, component, field, message, fix });
  };
  const out: RootContent[] = [];
  let open: { name: string; word: string; node: Paragraph; owned: RootContent[] } | null = null;
  for (const child of tree.children) {
    const marker = child.type === 'paragraph' && startOf(child).column === 1 ? sourceOf(child, text) : null;
    const opener = marker !== null ? OPENER.exec(marker) : null;
    if (opener) {
      if (open) {
        issue('MARKDOWN_BLOCK_NESTED', child, open.name, null, `A \`:::${opener[1]}\` block cannot be placed inside the \`:::${open.name}\` block.`, `Close \`:::${open.name}\` with \`:::\` first.`);
        continue;
      }
      open = { name: opener[1], word: opener[2] ?? '', node: child as Paragraph, owned: [] };
      if (!names.includes(open.name)) names.push(open.name);
      uses.push({ name: open.name, position: startOf(child) });
      continue;
    }
    if (marker !== null && CLOSER.test(marker)) {
      if (!open) {
        issue('MARKDOWN_BLOCK_CLOSE_UNEXPECTED', child, null, null, 'A closing `:::` without an open block.', 'Remove this line, or start a block above it.');
        continue;
      }
      const before = issues.length;
      // Soft mode: a block the code cannot build stays on the page as a visible problem box.
      const prepared = prepareBlock(open, pack, text, issue, images) ?? (soft ? ({ type: 'componentFence', data: { hast: problemBox(open.name, issues.slice(before)) } } satisfies SiteBlockNode) : null);
      if (prepared) out.push({ ...prepared, position: { start: open.node.position!.start, end: child.position!.end } } as unknown as RootContent);
      open = null;
      continue;
    }
    if (open) open.owned.push(child);
    else out.push(child);
  }
  if (open) issue('MARKDOWN_BLOCK_UNCLOSED', open.node, open.name, null, `The \`:::${open.name}\` block is not closed before the end of the page.`, 'Add a line with only `:::` after the block content.');
  tree.children = out;
  return { names, uses, issues, images };
}

export type Issue = (code: string, at: Nodes | SourcePosition, component: string | null, field: string | null, message: string, fix?: string | null) => void;

function prepareBlock(open: { name: string; word: string; node: Paragraph; owned: RootContent[] }, pack: BlockPack, text: string, issue: Issue, images: SiteBlockImage[]): SiteBlockNode | null {
  const block = pack.blocks.get(open.name);
  if (!block) {
    issue('BLOCKS_UNKNOWN', open.node, open.name, null, `\`:::${open.name}\` is not a block of this site.`, `Blocks of this site: ${[...pack.blocks.keys()].map((n) => `:::${n}`).join(', ')}.`);
    return null;
  }
  if (!wordOk(block, open.word, open.node, issue)) return null;
  const unsupported = block.fields.find((f) => !SUPPORTED.has(f.type));
  if (unsupported) {
    issue('BLOCKS_FIELD_TYPE_NOT_SUPPORTED', open.node, block.name, unsupported.name, `Field type "${unsupported.type}" is not supported yet (supported: list, text, heading, choices, quote, image).`, null);
    return null;
  }
  const tokens: Token[] = open.owned.map((node) => ({ cls: classify(node, text), node }));
  const bad = tokens.find((t) => t.cls === null);
  if (bad?.node.type === 'table') {
    // GFM tables (content-components.md §3.6) render in page content only; no field type reads one.
    issue('BLOCKS_CONTENT_UNEXPECTED', bad.node, block.name, null, `Tables are not supported in blocks; \`:::${block.name}\` expects ${expected(block.fields)}.`, 'Move the table out of the block (after the closing `:::`), or write it as a list.');
    return null;
  }
  if (bad) {
    issue('BLOCKS_CONTENT_UNEXPECTED', bad.node, block.name, null, `This content cannot be part of \`:::${block.name}\`; expected ${expected(block.fields)}.`, 'Move it out of the block (after the closing `:::`) or remove it.');
    return null;
  }
  const binding = bind(block.fields, tokens);
  if ('failAt' in binding) {
    const at = binding.failAt < tokens.length ? tokens[binding.failAt].node : open.node;
    issue('BLOCKS_CONTENT_UNEXPECTED', at, block.name, null, binding.failAt < tokens.length ? `Unexpected content in \`:::${block.name}\`; expected ${expected(block.fields)}.` : `\`:::${block.name}\` is missing required content: ${expected(block.fields)}.`, null);
    return null;
  }
  const children: ElementContent[] = [];
  let ok = true;
  const fail: Issue = (...args) => {
    ok = false;
    issue(...args);
  };
  const pending: SiteBlockImage[] = [];
  const answers = new Map<string, RenderedAnswers>();
  block.fields.forEach((field, index) => {
    const taken = tokens.filter((_, t) => binding.fields[t] === index).map((t) => t.node);
    if (taken.length === 0) return;
    const values: Element[] = [];
    for (const node of taken) {
      const value = renderField(block, field, node, open.word, text, fail, pending);
      if (value) values.push(value);
    }
    if (values.length !== taken.length) return;
    if (field.type === 'choices') answers.set(field.name, { list: taken[0], rendered: values[0] });
    // A field that may repeat is wrapped once, so the site finds it by name whatever the count.
    if (field.max === 1) children.push(values[0]);
    else children.push(element('div', { dataField: field.name }, lines(values)));
  });
  if (!ok) return null;
  warnVariantAnswers(block, open.word, answers, open.node, issue);
  images.push(...pending);
  const properties: Record<string, string | string[]> = { dataComponent: block.name, className: [block.name] };
  if (open.word !== '' && block.variants) properties.dataVariant = open.word;
  if (open.word !== '' && block.argument) properties.dataArgument = open.word;
  return { type: 'componentFence', data: { hast: element(BLOCK_ROOT_TAG, properties, lines(children)) } };
}

/** One occurrence of a field as HTML; `data-field` names it unless it sits in a repeated field's wrapper. */
function renderField(block: PackBlock, field: PackField, node: RootContent, word: string, text: string, fail: Issue, images: SiteBlockImage[]): Element | null {
  const named = field.max === 1 ? { dataField: field.name } : {};
  const inline = (paragraph: Paragraph | Heading, at: string): ElementContent[] | null => {
    const heading = paragraph.type === 'heading';
    const allowed = heading ? INLINE : INLINE_WITH_IMAGES;
    const foreign = findForeign(paragraph.children, allowed);
    if (foreign) {
      const { message, fix } = foreignProblem(foreign, heading ? 'heading fields' : 'block fields', allowed);
      fail('BLOCKS_INLINE_UNSUPPORTED', foreign, block.name, at, message, fix);
      return null;
    }
    if (isBlank(paragraph.children)) {
      fail('BLOCKS_FIELD_EMPTY', paragraph, block.name, at, `"${at}" is empty.`, null);
      return null;
    }
    return phrasingWithImages(paragraph.children, { component: block.name, field: at }, images);
  };
  switch (field.type) {
    case 'text': {
      const content = inline(node as Paragraph, field.name);
      return content && element('p', named, content);
    }
    case 'heading': {
      const content = inline(node as Heading, field.name);
      // A heading anchor (`{#id}`, page.ts headingAnchors) is carried on the node.
      const id = (node.data as { hProperties?: { id?: unknown } } | undefined)?.hProperties?.id;
      return content && element(`h${field.level}`, typeof id === 'string' ? { id, ...named } : named, content);
    }
    case 'image': {
      // classify() admitted a paragraph that is exactly one image. The figure is
      // filled by page.ts after the image is checked and described.
      const image = (node as Paragraph).children.find((c): c is Image => c.type === 'image');
      if (!image) return null;
      const figure = element('figure', named, []);
      images.push({ kind: 'figure', element: figure, image, component: block.name, field: field.name });
      return figure;
    }
    case 'quote': {
      return renderQuote(node as Blockquote, named, field.name, inline);
    }
    case 'list':
      return renderList(block, field, node as List, named, inline, fail);
    case 'choices':
      return renderChoices(block, field, node as List, { word, text, named, inline, fail, images });
    default:
      return null;
  }
}

type Inline = (paragraph: Paragraph | Heading, at: string) => ElementContent[] | null;

function itemCountOk(block: PackBlock, field: PackField, list: List, fail: Issue): boolean {
  const count = list.children.length;
  if (count >= field.minItems && (field.maxItems === null || count <= field.maxItems)) return true;
  fail('BLOCKS_ITEMS_COUNT', list, block.name, field.name, `"${field.name}" has ${count} item(s); allowed ${field.minItems}${field.maxItems === null ? ' or more' : `–${field.maxItems}`}.`, null);
  return false;
}

function itemParagraph(block: PackBlock, item: List['children'][number], at: string, fail: Issue): Paragraph | null {
  const paragraph = item.children.length === 1 && item.children[0].type === 'paragraph' ? item.children[0] : null;
  if (!paragraph) fail('BLOCKS_CONTENT_UNEXPECTED', item, block.name, at, 'Each item must be one line of text (no nested lists or extra paragraphs).', null);
  return paragraph;
}

function renderList(block: PackBlock, field: PackField, list: List, named: Element['properties'], inline: Inline, fail: Issue): Element | null {
  if (!itemCountOk(block, field, list, fail)) return null;
  const items: Element[] = [];
  list.children.forEach((item, n) => {
    const paragraph = itemParagraph(block, item, `${field.name}[${n}]`, fail);
    const content = paragraph && inline(paragraph, `${field.name}[${n}]`);
    if (content) items.push(element('li', { dataItem: true }, content));
  });
  return items.length === list.children.length ? element('ul', named, lines(items)) : null;
}

/** A block quote of paragraphs, whose children classify() or answerQuote() have checked. */
function renderQuote(quote: Blockquote, named: Element['properties'], at: string, inline: Inline): Element | null {
  const paragraphs: Element[] = [];
  for (const child of quote.children) {
    const content = inline(child as Paragraph, at);
    if (!content) return null;
    paragraphs.push(element('p', {}, content));
  }
  return element('blockquote', named, lines(paragraphs));
}

type ListItem = List['children'][number];

/**
 * The children of one answer: its paragraph, and a quote under it when the field
 * has `itemQuote`. Without the key this is the check of any list item.
 */
function answerParts(block: PackBlock, field: PackField, item: ListItem, at: string, fail: Issue): { paragraph: Paragraph; quote: Blockquote | null } | null {
  if (field.itemQuote === undefined) {
    const paragraph = itemParagraph(block, item, at, fail);
    return paragraph && { paragraph, quote: null };
  }
  const [first, second] = item.children;
  const hasQuote = second?.type === 'blockquote';
  // The parser keeps a list tight when the blank line is inside one item, so `item.spread` is checked here.
  if (first?.type !== 'paragraph' || item.children.length > 2 || (second && !hasQuote) || item.spread) {
    fail('BLOCKS_CONTENT_UNEXPECTED', item, block.name, at, 'Each answer must be one line of text, optionally with one block quote directly under it (no blank line).', null);
    return null;
  }
  return { paragraph: first, quote: hasQuote ? second : null };
}

/** The quote under an answer: like a `quote` field, with `data-field` from `itemQuote`. */
function answerQuote(block: PackBlock, field: PackField, quote: Blockquote, answerAt: string, inline: Inline, fail: Issue): Element | null {
  const name = field.itemQuote!;
  const at = `${answerAt}.${name}`;
  if (quote.children.length === 0) {
    fail('BLOCKS_FIELD_EMPTY', quote, block.name, at, `"${at}" is empty.`, null);
    return null;
  }
  const foreign = quote.children.find((child) => child.type !== 'paragraph');
  if (foreign) {
    fail('BLOCKS_CONTENT_UNEXPECTED', foreign, block.name, at, 'A quote under an answer can hold only paragraphs of text.', null);
    return null;
  }
  return renderQuote(quote, { dataField: name }, at, inline);
}

type Answer = { id: string | null; correct: boolean; content: ElementContent[]; quote: Element | null; item: ListItem };

/** The answer's text comes first, then its quote with no space between: the text reads the same with or without one. */
function answerElement(answer: Answer): Element {
  const properties: Element['properties'] = { dataItem: true };
  if (answer.id) properties.dataOptionId = answer.id;
  properties.dataCorrect = answer.correct ? 'true' : 'false';
  const children = answer.quote ? [...answer.content, answer.quote] : answer.content;
  return element('li', properties, children);
}

/** What renderChoices needs of the block being prepared. */
interface ChoicesContext {
  word: string;
  text: string;
  named: Element['properties'];
  inline: Inline;
  fail: Issue;
  images: SiteBlockImage[];
}

/** Answers `- [ ] text {#a1}` / `- [x] text {#a2}`: IDs bound to correctness, the variant's rule checked. */
function renderChoices(block: PackBlock, field: PackField, list: List, choices: ChoicesContext): Element | null {
  const { word, text, named, inline, fail, images } = choices;
  if (!itemCountOk(block, field, list, fail)) return null;
  const options: Answer[] = [];
  list.children.forEach((item, n) => {
    const at = `${field.name}[${n}]`;
    const parts = answerParts(block, field, item, at, fail);
    if (!parts) return;
    const { paragraph } = parts;
    const source = sourceOf(paragraph, text);
    const marker = TASK_MARKER.exec(source)!;
    const first = paragraph.children[0];
    if (first?.type !== 'text' || !first.value.startsWith(marker[0])) {
      fail('BLOCKS_CONTENT_UNEXPECTED', paragraph, block.name, at, 'An answer must start with `[ ] ` or `[x] `.', null);
      return;
    }
    const rest: PhrasingContent[] = [{ ...first, value: first.value.slice(marker[0].length) }, ...paragraph.children.slice(1)];
    let id: string | null = null;
    const suffix = OPTION_ID_SUFFIX.exec(source.slice(marker[0].length));
    if (suffix) {
      const last = rest[rest.length - 1];
      const parsed = last?.type === 'text' ? OPTION_ID_SUFFIX.exec(last.value) : null;
      if (!OPTION_ID_PATTERN.test(suffix[1]) || !parsed || parsed[1] !== suffix[1]) {
        fail('BLOCKS_OPTION_ID_INVALID', paragraph, block.name, `${at}.id`, `Invalid answer ID ${JSON.stringify(suffix[1])}.`, 'An answer ID starts with a letter and has only letters, digits, `_` and `-`, e.g. `{#a2}`.');
        return;
      }
      rest[rest.length - 1] = { ...(last as { type: 'text'; value: string }), value: (last as { value: string }).value.slice(0, parsed.index) };
      id = suffix[1];
    }
    if (isBlank(rest)) {
      fail('BLOCKS_FIELD_EMPTY', paragraph, block.name, at, 'The answer text is empty.', null);
      return;
    }
    const foreign = findForeign(rest, INLINE_WITH_IMAGES);
    if (foreign) {
      const { message, fix } = foreignProblem(foreign, 'answers', INLINE_WITH_IMAGES);
      fail('BLOCKS_INLINE_UNSUPPORTED', foreign, block.name, at, message, fix);
      return;
    }
    const content = phrasingWithImages(rest, { component: block.name, field: at }, images);
    const quote = parts.quote && answerQuote(block, field, parts.quote, at, inline, fail);
    if (parts.quote && !quote) return;
    options.push({ id, correct: marker[1] !== ' ', content, quote, item });
  });
  if (options.length !== list.children.length) return null;
  const withId = options.filter((o) => o.id !== null);
  if (field.ids === 'required' || withId.length > 0) {
    const missing = options.find((o) => o.id === null);
    if (missing) {
      fail('BLOCKS_OPTION_ID_MISSING', missing.item, block.name, field.name, field.ids === 'required' ? 'Every answer needs an ID, e.g. `- [ ] Left {#a1}`.' : 'This answer has no ID, but other answers have one.', 'Give every answer its own `{#…}`.');
      return null;
    }
  }
  if (field.ids === 'forbidden' && withId.length > 0) {
    fail('BLOCKS_OPTION_ID_FORBIDDEN', withId[0].item, block.name, field.name, 'Answers of this block take no IDs.', 'Remove the `{#…}` suffixes.');
    return null;
  }
  const seen = new Set<string>();
  for (const option of withId) {
    if (seen.has(option.id!)) {
      fail('BLOCKS_OPTION_ID_DUPLICATE', option.item, block.name, field.name, `The answer ID ${JSON.stringify(option.id)} is used twice.`, 'Give each answer its own ID.');
      return null;
    }
    seen.add(option.id!);
  }
  const rule = field.correct[word] ?? 'any';
  const correct = options.filter((o) => o.correct).length;
  if ((rule === 'exactly-one' && correct !== 1) || (rule === 'at-least-one' && correct < 1)) {
    fail('BLOCKS_CORRECT_COUNT', list, block.name, field.name, rule === 'exactly-one' ? `Mark exactly one right answer with \`[x]\` (found ${correct}).` : 'Mark at least one right answer with `[x]`.', rule === 'exactly-one' && block.variants?.has('multiple') ? `For several right answers write \`:::${block.name} multiple\`.` : null);
    return null;
  }
  const items = options.map(answerElement);
  return element('ul', { ...named, dataSelect: rule === 'exactly-one' ? 'single' : 'multiple' }, lines(items));
}

/** The field of each token, from a run of the field automaton (unique by the pack check), or the first failing token. */
function bind(fields: readonly PackField[], tokens: readonly Token[]): { fields: number[] } | { failAt: number } {
  type Run = { state: ReturnType<typeof stepStates>[number]['next'] | typeof START; taken: number[] };
  let runs: Run[] = [{ state: START, taken: [] }];
  for (let t = 0; t < tokens.length; t += 1) {
    const next: Run[] = [];
    for (const run of runs) for (const move of stepStates(fields, run.state, tokens[t].cls!)) next.push({ state: move.next, taken: [...run.taken, move.field] });
    if (next.length === 0) return { failAt: t };
    runs = next;
  }
  const accepted = runs.find((run) => isAccepting(fields, run.state));
  return accepted ? { fields: accepted.taken } : { failAt: tokens.length };
}

function expected(fields: readonly PackField[]): string {
  return fields.map((f) => `${f.name} (${f.type === 'list' ? 'a bullet list' : f.type}${f.min === 0 ? ', optional' : ''})`).join(', ');
}

function element(tagName: string, properties: Element['properties'], children: ElementContent[]): Element {
  return { type: 'element', tagName, properties, children };
}

// Block children separated by newlines, like mdast-util-to-hast does.
function lines(children: readonly ElementContent[]): ElementContent[] {
  const out: ElementContent[] = [{ type: 'text', value: '\n' }];
  for (const child of children) out.push(child, { type: 'text', value: '\n' });
  return out;
}
