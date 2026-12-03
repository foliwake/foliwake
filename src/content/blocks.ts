// Readable Markdown component blocks:
// `:::hero` … `:::` and `:::question` … `:::` on pages that opt in with front
// matter `authoring: blocks-v1`. Not a directive parser: markers are root-level
// CommonMark paragraphs recognised from their SOURCE text (so escapes such as
// `\:::hero` and markers inside code stay literal), and a line audit rejects
// every other line that looks like a marker (inside a list or quote, swallowed
// by a paragraph, turned into a setext heading, indented, extra tokens). A
// block's owned children are mapped to a component payload field by field;
// anything not in the mapping is an error at its own source position, never
// stripped.

import type { Blockquote, Heading, Image, List, Nodes, Paragraph, PhrasingContent, Root, RootContent } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import type { HeroPayload, ImagePayload } from './schemas.js';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { softBreaksAsSpaces } from './soft-breaks.js';
import { looksLikeTable } from './tables.js';
export { AUTHORING_DIALECTS } from '@foliwake/release-formats/constants';

/** Component names available as Markdown blocks. */
export type BlockName = 'hero' | 'question';
const BLOCK_NAMES: readonly BlockName[] = Object.freeze(['hero', 'question']);
const isBlockName = (name: string): name is BlockName => (BLOCK_NAMES as readonly string[]).includes(name);

/** Standalone question card (new component; Markdown blocks only, prototype). */
export type QuestionPayload = {
  prompt: string;
  setup?: string;
  image?: ImagePayload;
  options: { text: string }[];
  /** 0-based index of the one correct option */
  correct: number;
  feedback: string;
};

/** A block diagnostic: position in the page source, plus component and field. */
export interface BlockIssue {
  code: string;
  position: SourcePosition;
  component: string | null;
  field: string | null;
  message: string;
  fix: string | null;
}

/** An image field of a block, resolved by page.ts like any other image. */
export interface BlockImage {
  field: 'image.src';
  src: string;
  position: SourcePosition;
}

export type MappedBlock =
  | { name: 'hero'; value: HeroPayload; image: BlockImage | null; titlePosition: SourcePosition; position: SourcePosition }
  | { name: 'question'; value: QuestionPayload; image: BlockImage | null; position: SourcePosition };

/** The node that replaces a block's markers and owned children in the page tree. */
export interface ComponentBlockNode {
  type: 'componentBlock';
  /** index into ExtractedBlocks.blocks */
  data: { block: number };
  position?: Nodes['position'];
}

export interface ExtractedBlocks {
  /** Blocks that mapped without issues, in document order. */
  blocks: MappedBlock[];
  /** Names of every recognised block (mapped or not), in document order, unique. */
  names: BlockName[];
  issues: BlockIssue[];
}

const OPENER = /^:::([a-z][a-z0-9-]*)[ \t]*$/;
const CLOSER = /^:::[ \t]*$/;
// A line that would read as a marker after removing indentation and any
// block quote / list item prefixes (`> `, `- `, `1. `), e.g. a marker an
// author put inside a list or quote.
const MARKER_LIKE = /^(?:[ \t]*(?:>|[-*+]|\d{1,9}[.)])(?=[ \t]|$)[ \t]?)*[ \t]*:::/;

function startOf(node: Nodes): SourcePosition {
  if (!node.position) throw new TypeError('blocks: the parser gave a node without a position');
  return { line: node.position.start.line, column: node.position.start.column };
}

function sourceOf(node: Nodes, text: string): string {
  const { start, end } = node.position ?? {};
  if (start?.offset === undefined || end?.offset === undefined) throw new TypeError('blocks: a node without offsets');
  return text.slice(start.offset, end.offset);
}

type Marker = { kind: 'open'; name: string; node: Paragraph } | { kind: 'close'; node: Paragraph };

function markerOf(node: RootContent, text: string): Marker | null {
  if (node.type !== 'paragraph' || startOf(node).column !== 1) return null;
  const source = sourceOf(node, text);
  const open = OPENER.exec(source);
  if (open) return { kind: 'open', name: open[1], node };
  if (CLOSER.test(source)) return { kind: 'close', node };
  return null;
}

/**
 * Splices blocks into `tree` (opted-in pages only): each `:::name` … `:::`
 * range of root children becomes one `componentBlock` node. Returns the
 * mapped payloads and every issue. With any marker issue nothing is spliced
 * (the page is an error and is not rendered, so no prose is ever consumed).
 */
export function extractBlocks(tree: Root, text: string): ExtractedBlocks {
  const issues: BlockIssue[] = [];
  const names: BlockName[] = [];
  const issue = (code: string, node: Nodes | SourcePosition, component: string | null, field: string | null, message: string, fix: string | null = null): void => {
    issues.push({ code, position: 'type' in node ? startOf(node) : node, component, field, message, fix });
  };

  // 1. Pair markers among the root children.
  type Range = { name: string; open: Paragraph; start: number; end: number };
  const ranges: Range[] = [];
  const markerLines = new Set<number>();
  let current: { name: string; open: Paragraph; start: number; depth: number } | null = null;
  tree.children.forEach((child, index) => {
    const marker = markerOf(child, text);
    if (!marker) return;
    markerLines.add(startOf(marker.node).line);
    if (marker.kind === 'open') {
      if (isBlockName(marker.name) && !names.includes(marker.name)) names.push(marker.name);
      if (current) {
        current.depth += 1;
        issue('MARKDOWN_BLOCK_NESTED', marker.node, current.name, null, `A \`:::${marker.name}\` block cannot be placed inside the \`:::${current.name}\` block.`, `Close \`:::${current.name}\` with \`:::\` before starting \`:::${marker.name}\`.`);
        return;
      }
      current = { name: marker.name, open: marker.node, start: index, depth: 0 };
      return;
    }
    if (!current) {
      issue('MARKDOWN_BLOCK_CLOSE_UNEXPECTED', marker.node, null, null, 'A closing `:::` without an open block.', 'Remove this line, or start a block above it with `:::hero` or `:::question`. To show `:::` as text, write `\\:::`.');
      return;
    }
    if (current.depth > 0) {
      current.depth -= 1; // closes a nested (already reported) block
      return;
    }
    ranges.push({ name: current.name, open: current.open, start: current.start, end: index });
    current = null;
  });
  if (current) {
    const open = (current as { name: string; open: Paragraph }).open;
    const name = (current as { name: string }).name;
    issue('MARKDOWN_BLOCK_UNCLOSED', open, name, null, `The \`:::${name}\` block is not closed before the end of the page.`, 'Add a line with only `:::` (and an empty line before it) after the block content.');
  }

  // 2. Line audit: every other line that looks like a marker is an error.
  const skip = new Set<number>();
  visitParents(tree, (node) => {
    if ((node.type === 'code' || node.type === 'yaml') && node.position) {
      for (let line = node.position.start.line; line <= node.position.end.line; line += 1) skip.add(line);
    }
  });
  text.split(/\r\n|\n|\r/).forEach((line, index) => {
    const lineNumber = index + 1;
    if (skip.has(lineNumber) || markerLines.has(lineNumber) || !MARKER_LIKE.test(line)) return;
    const column = line.indexOf(':') + 1;
    if (column === 1 && !/^:::[a-z][a-z0-9-]*[ \t]*$/.test(line) && !/^:::[ \t]*$/.test(line)) {
      issue('MARKDOWN_BLOCK_MARKER_INVALID', { line: lineNumber, column }, null, null, `Invalid block marker ${JSON.stringify(line.trim())}.`, 'Write exactly `:::hero`, `:::question` or `:::` on its own line. Labels, attributes, IDs and `::::` are not supported. To show it as text, write `\\:::`.');
      return;
    }
    issue('MARKDOWN_BLOCK_MARKER_MISPLACED', { line: lineNumber, column }, null, null, `${JSON.stringify(line.trim())} is not a block marker here: a marker must be its own paragraph at column 1, outside lists and quotes.`, 'Put an empty line before and after the marker and remove any indentation, list or quote prefix. To show it as text, write `\\:::`.');
  });

  for (const range of ranges) {
    if (!isBlockName(range.name)) {
      issue('MARKDOWN_BLOCK_UNKNOWN', range.open, range.name, null, `\`:::${range.name}\` is not available as a Markdown block.`, 'Available blocks: `:::hero`, `:::question`. Other components are written as ```component fences.');
    }
  }
  if (issues.length > 0) return { blocks: [], names, issues };

  // 3. Map each block and splice it into the tree (from the end, so indexes hold).
  const blocks: MappedBlock[] = [];
  const mapped: { range: Range; block: MappedBlock | null }[] = ranges.map((range) => {
    const owned = tree.children.slice(range.start + 1, range.end);
    const before = issues.length;
    const block = range.name === 'hero' ? mapHero(range.open, owned, text, issue) : mapQuestion(range.open, owned, text, issue);
    return { range, block: issues.length === before ? block : null };
  });
  for (let i = mapped.length - 1; i >= 0; i -= 1) {
    const { range } = mapped[i];
    const closer = tree.children[range.end];
    const node: ComponentBlockNode = {
      type: 'componentBlock',
      data: { block: -1 },
      position: { start: range.open.position!.start, end: closer.position!.end },
    };
    tree.children.splice(range.start, range.end - range.start + 1, node as unknown as RootContent);
  }
  // Number the spliced nodes in document order.
  let next = 0;
  for (const child of tree.children) {
    if ((child as unknown as { type: string }).type !== 'componentBlock') continue;
    const entry = mapped[next];
    (child as unknown as ComponentBlockNode).data.block = entry.block ? blocks.push(entry.block) - 1 : -1;
    next += 1;
  }
  return { blocks, names, issues };
}

type Issue = (code: string, node: Nodes | SourcePosition, component: string | null, field: string | null, message: string, fix?: string | null) => void;

const FORMATTING: Readonly<Record<string, string>> = {
  emphasis: 'Emphasis',
  strong: 'Bold text',
  inlineCode: 'Inline code',
  link: 'A link',
  linkReference: 'A link',
  break: 'A hard line break',
  image: 'An image',
  imageReference: 'An image',
  footnoteReference: 'A footnote',
};

/** Plain text of a field: only `text` children; soft line breaks become one space. Null when it reported an issue. */
function plainText(children: PhrasingContent[], component: string, field: string, issue: Issue): string | null {
  let ok = true;
  let value = '';
  for (const child of children) {
    if (child.type === 'text') {
      value += child.value;
      continue;
    }
    ok = false;
    if (child.type === 'html') {
      issue('CONTENT_RAW_HTML', child, component, field, `Raw HTML is not allowed: ${JSON.stringify(child.value.replace(/\s+/g, ' ').slice(0, 40))}.`, 'Remove the HTML or write it as text. To show it as text, write `&lt;` instead of `<`.');
      continue;
    }
    const what = FORMATTING[child.type] ?? `"${child.type}" content`;
    issue('MARKDOWN_BLOCK_UNSUPPORTED', child, component, field, `${what} is not supported in this field; it would be lost.`, 'Write this field as plain text (formatting is not supported in blocks yet).');
  }
  return ok ? softBreaksAsSpaces(value) : null;
}

function isTable(node: Paragraph, text: string): boolean {
  return looksLikeTable(sourceOf(node, text));
}

function hasImage(node: Paragraph): boolean {
  return node.children.some((child) => child.type === 'image' || child.type === 'imageReference');
}

/** `{src, alt}` of a paragraph that is exactly one inline image; null when it reported an issue. */
function imageOf(node: Paragraph, component: string, issue: Issue): { image: Image; value: ImagePayload } | null {
  const children = node.children.filter((child) => !(child.type === 'text' && child.value.trim() === ''));
  const only = children.length === 1 ? children[0] : null;
  if (!only || (only.type !== 'image' && only.type !== 'imageReference')) {
    issue('MARKDOWN_BLOCK_UNSUPPORTED', node, component, 'image', 'An image must be a paragraph of its own (no text or other images next to it).', 'Put the image on its own line with empty lines around it: `![what it shows](images/file.jpg)`.');
    return null;
  }
  if (only.type === 'imageReference') {
    issue('MARKDOWN_BLOCK_UNSUPPORTED', only, component, 'image.src', 'Reference-style images are not supported in blocks.', 'Write the image inline: `![what it shows](images/file.jpg)`.');
    return null;
  }
  if (only.title !== null && only.title !== undefined) {
    issue('MARKDOWN_BLOCK_UNSUPPORTED', only, component, 'image', 'Image titles are not supported in blocks; the title would be lost.', 'Remove the quoted title after the image path.');
    return null;
  }
  return { image: only, value: { src: only.url, alt: only.alt ?? '' } };
}

function expectHeading(node: RootContent | undefined, opener: Paragraph, component: string, field: string, issue: Issue): Heading | null {
  if (!node) {
    issue('COMPONENT_FIELD_MISSING', opener, component, field, `The \`:::${component}\` block needs a \`##\` heading first (${field}).`, `Start the block with \`## …\` after \`:::${component}\`.`);
    return null;
  }
  if (node.type !== 'heading' || node.depth !== 2) {
    issue('MARKDOWN_BLOCK_UNEXPECTED', node, component, field, `The \`:::${component}\` block must start with a \`##\` heading (${field}).`, 'Write the first line of the block as `## …`.');
    return null;
  }
  return node;
}

function unexpected(node: RootContent, component: string, expected: string, issue: Issue): void {
  issue('MARKDOWN_BLOCK_UNEXPECTED', node, component, null, `This content is not allowed here in a \`:::${component}\` block; expected ${expected}.`, `Move it out of the block (after the closing \`:::\`) or remove it.`);
}

// Rejects content that is never valid inside a block (raw HTML, tables) before the field mapping.
function precheck(owned: RootContent[], component: string, text: string, issue: Issue): boolean {
  let ok = true;
  for (const node of owned) {
    if (node.type === 'html') {
      ok = false;
      issue('CONTENT_RAW_HTML', node, component, null, `Raw HTML is not allowed: ${JSON.stringify(node.value.replace(/\s+/g, ' ').slice(0, 40))}.`, 'Remove the HTML or write it as text.');
    } else if (node.type === 'table' || (node.type === 'paragraph' && isTable(node, text))) {
      ok = false;
      issue('MARKDOWN_BLOCK_UNSUPPORTED', node, component, null, 'Tables are not supported in blocks; the table would be lost.', 'Move the table out of the block, or write it as a list.');
    }
  }
  return ok;
}

function mapHero(opener: Paragraph, owned: RootContent[], text: string, issue: Issue): MappedBlock | null {
  if (!precheck(owned, 'hero', text, issue)) return null;
  let index = 0;
  const heading = expectHeading(owned[index], opener, 'hero', 'title', issue);
  if (!heading) return null;
  index += 1;
  const title = plainText(heading.children, 'hero', 'title', issue);
  if (title === null) return null;
  if (title.trim() === '') {
    issue('COMPONENT_FIELD_EMPTY', heading, 'hero', 'title', 'The hero title is empty.', 'Write the title after `## `.');
    return null;
  }
  const value: HeroPayload = { title };
  let image: BlockImage | null = null;
  const next = owned[index];
  if (next?.type === 'paragraph' && !hasImage(next)) {
    const description = plainText(next.children, 'hero', 'description', issue);
    if (description === null) return null;
    value.description = description;
    index += 1;
  }
  const maybeImage = owned[index];
  if (maybeImage?.type === 'paragraph' && hasImage(maybeImage)) {
    const found = imageOf(maybeImage, 'hero', issue);
    if (!found) return null;
    value.image = found.value;
    image = { field: 'image.src', src: found.value.src, position: startOf(found.image) };
    index += 1;
  }
  if (index < owned.length) {
    unexpected(owned[index], 'hero', 'nothing after the heading, an optional paragraph and an optional image', issue);
    return null;
  }
  return { name: 'hero', value, image, titlePosition: startOf(heading), position: startOf(opener) };
}

const OPTION_MARKER = /^\[([ xX])\] /;

function mapQuestion(opener: Paragraph, owned: RootContent[], text: string, issue: Issue): MappedBlock | null {
  if (!precheck(owned, 'question', text, issue)) return null;
  let index = 0;
  const heading = expectHeading(owned[index], opener, 'question', 'prompt', issue);
  if (!heading) return null;
  index += 1;
  const prompt = plainText(heading.children, 'question', 'prompt', issue);
  if (prompt === null) return null;
  if (prompt.trim() === '') {
    issue('COMPONENT_FIELD_EMPTY', heading, 'question', 'prompt', 'The question is empty.', 'Write the question after `## `.');
    return null;
  }
  const value: Partial<QuestionPayload> & { prompt: string } = { prompt };
  let image: BlockImage | null = null;
  let next = owned[index];
  if (next?.type === 'paragraph' && !hasImage(next)) {
    const setup = plainText(next.children, 'question', 'setup', issue);
    if (setup === null) return null;
    value.setup = setup;
    index += 1;
    next = owned[index];
  }
  if (next?.type === 'paragraph' && hasImage(next)) {
    const found = imageOf(next, 'question', issue);
    if (!found) return null;
    value.image = found.value;
    image = { field: 'image.src', src: found.value.src, position: startOf(found.image) };
    index += 1;
    next = owned[index];
  }
  if (!next || next.type !== 'list') {
    if (next) unexpected(next, 'question', 'the answer list (`- [ ] …`, one `- [x] …`)', issue);
    else issue('COMPONENT_FIELD_MISSING', opener, 'question', 'options', 'The question has no answer list.', 'Add a list of answers: `- [ ] wrong`, `- [x] right`.');
    return null;
  }
  const options = mapOptions(next, text, issue);
  if (!options) return null;
  value.options = options.options;
  value.correct = options.correct;
  index += 1;
  next = owned[index];
  if (!next || next.type !== 'blockquote') {
    if (next) unexpected(next, 'question', 'the explanation as a block quote (`> …`)', issue);
    else issue('COMPONENT_FIELD_MISSING', next ?? opener, 'question', 'feedback', 'The question has no explanation.', 'Add the explanation after the answers as a block quote: `> Why this answer is right.`');
    return null;
  }
  const feedback = mapExplanation(next, issue);
  if (feedback === null) return null;
  value.feedback = feedback;
  index += 1;
  if (index < owned.length) {
    unexpected(owned[index], 'question', 'nothing after the explanation', issue);
    return null;
  }
  return { name: 'question', value: value as QuestionPayload, image, position: startOf(opener) };
}

function mapOptions(list: List, text: string, issue: Issue): { options: { text: string }[]; correct: number } | null {
  if (list.ordered) {
    issue('MARKDOWN_BLOCK_UNEXPECTED', list, 'question', 'options', 'Answers must be a bullet list, not a numbered list.', 'Write each answer as `- [ ] …` (one `- [x] …` for the right answer).');
    return null;
  }
  if (list.spread) {
    issue('MARKDOWN_BLOCK_UNEXPECTED', list, 'question', 'options', 'Answers must be a tight list: no empty lines between them.', 'Remove the empty lines between the answers.');
    return null;
  }
  const options: { text: string }[] = [];
  const checked: number[] = [];
  let ok = true;
  list.children.forEach((item, index) => {
    const field = `options[${index}]`;
    const paragraph = item.children.length === 1 && item.children[0].type === 'paragraph' ? item.children[0] : null;
    if (!paragraph || item.spread) {
      ok = false;
      issue('MARKDOWN_BLOCK_UNEXPECTED', item.children[1] ?? item, 'question', field, 'Each answer must be one line of text (no nested lists or extra paragraphs).', 'Keep each answer on one `- [ ] …` line.');
      return;
    }
    const source = sourceOf(paragraph, text);
    const marker = OPTION_MARKER.exec(source);
    const first = paragraph.children[0];
    if (!marker || first?.type !== 'text' || !first.value.startsWith(marker[0])) {
      ok = false;
      issue('COMPONENT_QUESTION_OPTION_MARKER', paragraph, 'question', field, 'An answer must start with `[ ] ` or `[x] `.', 'Write `- [ ] answer` for a wrong answer and `- [x] answer` for the right one.');
      return;
    }
    const rest: PhrasingContent[] = [{ ...first, value: first.value.slice(marker[0].length) }, ...paragraph.children.slice(1)];
    const textValue = plainText(rest, 'question', field, issue);
    if (textValue === null) {
      ok = false;
      return;
    }
    if (textValue.trim() === '') {
      ok = false;
      issue('COMPONENT_FIELD_EMPTY', paragraph, 'question', field, 'The answer text is empty.', 'Write the answer after `[ ] `.');
      return;
    }
    if (marker[1] !== ' ') checked.push(index);
    options.push({ text: textValue });
  });
  if (!ok) return null;
  if (options.length < 2) {
    issue('COMPONENT_LIST_TOO_SHORT', list, 'question', 'options', `The question has ${options.length} answer; it needs at least 2.`, 'Add another `- [ ] …` answer.');
    return null;
  }
  if (checked.length === 0) {
    issue('COMPONENT_QUESTION_CORRECT_MISSING', list, 'question', 'options', 'No answer is marked as correct.', 'Mark exactly one answer as correct: `- [x] …`.');
    return null;
  }
  if (checked.length > 1) {
    issue('COMPONENT_QUESTION_CORRECT_MULTIPLE', list.children[checked[1]], 'question', `options[${checked[1]}]`, 'More than one answer is marked as correct; exactly one is supported.', 'Leave `[x]` on one answer and change the others to `[ ]`.');
    return null;
  }
  return { options, correct: checked[0] };
}

function mapExplanation(quote: Blockquote, issue: Issue): string | null {
  const paragraph = quote.children.length === 1 && quote.children[0].type === 'paragraph' ? quote.children[0] : null;
  if (!paragraph) {
    issue('MARKDOWN_BLOCK_UNEXPECTED', quote.children[1] ?? quote, 'question', 'feedback', 'The explanation must be one paragraph of text.', 'Write the explanation as one `> …` paragraph.');
    return null;
  }
  const value = plainText(paragraph.children, 'question', 'feedback', issue);
  if (value === null) return null;
  if (value.trim() === '') {
    issue('COMPONENT_FIELD_EMPTY', quote, 'question', 'feedback', 'The explanation is empty.', 'Write the explanation after `> `.');
    return null;
  }
  return value;
}
