// Page sections (`authoring: blocks-v3`, docs: "sections of a page"). A page is a list of
// sections: read from the one parsed tree, with original source positions and before blocks
// are read. A separator is a root-level thematic break whose source line is exactly `---`,
// outside any block. `:::section-metadata` has its own grammar: `key: value` lines read
// literally from the source of the one paragraph between its markers. Separators and metadata
// leave the tree here; the wrappers are added last, after everything else has been checked.

import type { Properties } from 'hast';
import type { Nodes, Paragraph, Root, RootContent } from 'mdast';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { SECTION_METADATA_BLOCK } from './pack.js';
import { OPTION_ID_PATTERN } from './schemas.js';
import { blockMarkerOf } from './site-blocks.js';

export const SECTION_LIMITS = Object.freeze({ keys: 20, valueLength: 200 });

const KEY_PATTERN = /^[a-z][a-z0-9-]*$/;
const STYLE_WORD_PATTERN = /^[a-z][a-z0-9-]*$/;
const MALFORMED_MARKER_PATTERN = new RegExp(`^\\s*:::${SECTION_METADATA_BLOCK}(?![a-z0-9-])`);
// C0 and C1 controls, including tab inside a value, and the Unicode line separators: a value is one line.
const CONTROL_CHARACTER = /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{2028}\u{2029}]/u;
const LINE = /[^\r\n]+/g;

type SectionReport = (code: string, position: SourcePosition, message: string, fix?: string | null, extra?: { component?: string | null; field?: string | null }) => unknown;

/** One section of a page: its first possible source offset and the wrapper's properties. */
export interface PageSection {
  startOffset: number;
  properties: Properties;
}

export interface SectionLayout {
  sections: PageSection[];
  /** The `data-section-*` attribute names the page uses: the sanitizer allows exactly these. */
  attributeNames: string[];
}

/** A heading anchor of the page (page.ts headingAnchors). */
export interface HeadingAnchor {
  id: string;
  position: SourcePosition;
}

/** The wrapper of a section's children: rendered by render.ts. */
export interface PageSectionNode {
  type: 'pageSection';
  data: { properties: Properties };
  children: RootContent[];
}

interface MetadataValues {
  id: string | null;
  style: string | null;
  others: Map<string, string>;
}

interface SectionState {
  startOffset: number;
  /** The separator that opened this section; null for the first. */
  opener: Nodes | null;
  /** The first metadata marker of this section. */
  metadataMarker: Nodes | null;
  hasContent: boolean;
  metadata: MetadataValues;
}

interface SectionId {
  id: string;
  position: SourcePosition;
  isAnchor: boolean;
}

function offsetsOf(node: Nodes): { start: number; end: number } {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) throw new TypeError('sections: the parser gave a node without offsets');
  return { start, end };
}

function positionOf(node: Nodes): SourcePosition {
  if (!node.position) throw new TypeError('sections: the parser gave a node without a position');
  return { line: node.position.start.line, column: node.position.start.column };
}

/** The whole source line holding `offset`, without its line ending. */
function sourceLineAt(text: string, offset: number): string {
  const start = text.lastIndexOf('\n', offset - 1) + 1;
  const newline = text.indexOf('\n', offset);
  const end = newline === -1 ? text.length : newline;
  return text.slice(start, end).replace(/\r$/, '');
}

function isDashRule(node: Nodes, text: string): boolean {
  const { start } = offsetsOf(node);
  return node.type === 'thematicBreak' && text[start] === '-';
}

function isSeparator(node: Nodes, text: string): boolean {
  return isDashRule(node, text) && sourceLineAt(text, offsetsOf(node).start) === '---';
}

/** A setext heading underlined with `---`: the author probably meant a separator. */
function setextUnderline(node: Nodes, text: string): SourcePosition | null {
  if (node.type !== 'heading' || !node.position) return null;
  const isMultiLine = node.position.start.line !== node.position.end.line;
  if (!isMultiLine) return null;
  const underline = sourceLineAt(text, offsetsOf(node).end - 1);
  return underline.trim() === '---' ? { line: node.position.end.line, column: 1 } : null;
}

function emptyMetadata(): MetadataValues {
  return { id: null, style: null, others: new Map() };
}

function newSection(startOffset: number, opener: Nodes | null): SectionState {
  return { startOffset, opener, metadataMarker: null, hasContent: false, metadata: emptyMetadata() };
}

function wrapperProperties(metadata: MetadataValues): Properties {
  const properties: Properties = { 'data-section': true };
  if (metadata.id !== null) properties.id = metadata.id;
  if (metadata.style !== null) properties['data-section-style'] = metadata.style;
  for (const [key, value] of metadata.others) properties[`data-section-${key}`] = value;
  return properties;
}

/** The index of the marker closing the metadata opened at `from`; -1 when it is not closed before another block opens. */
function metadataCloser(children: readonly RootContent[], from: number, text: string): number {
  for (let index = from + 1; index < children.length; index += 1) {
    const marker = blockMarkerOf(children[index], text);
    if (marker?.kind === 'close') return index;
    if (marker?.kind === 'open') return -1;
  }
  return -1;
}

/** Reads the `key: value` lines of one paragraph literally from its source. */
class MetadataReader {
  private readonly seen = new Set<string>();
  readonly values = emptyMetadata();

  constructor(
    private readonly text: string,
    private readonly report: SectionReport,
    private readonly ids: SectionId[],
  ) {}

  private at(offset: number): SourcePosition {
    const lineStart = this.text.lastIndexOf('\n', offset - 1) + 1;
    const line = this.text.slice(0, offset).split('\n').length;
    return { line, column: offset - lineStart + 1 };
  }

  private malformed(offset: number, message: string): void {
    this.report('SECTION_METADATA_MALFORMED', this.at(offset), message, 'Write `key: value` lines, one paragraph between the `:::section-metadata` and `:::` markers.', { component: SECTION_METADATA_BLOCK });
  }

  readParagraph(paragraph: Paragraph): void {
    const { start, end } = offsetsOf(paragraph);
    for (const match of this.text.slice(start, end).matchAll(LINE)) {
      this.readLine(match[0], start + match.index);
    }
  }

  private readLine(line: string, lineOffset: number): void {
    const keyOffset = lineOffset + (line.length - line.trimStart().length);
    const colon = line.indexOf(':');
    if (colon === -1) {
      this.malformed(keyOffset, `This line has no colon: ${JSON.stringify(line.trim())}.`);
      return;
    }
    const key = line.slice(0, colon).trim();
    const rawValue = line.slice(colon + 1);
    const value = rawValue.trim();
    if (CONTROL_CHARACTER.test(key) || CONTROL_CHARACTER.test(value)) {
      this.malformed(keyOffset, 'This line has a control character.');
      return;
    }
    const valueOffset = lineOffset + colon + 1 + (rawValue.length - rawValue.trimStart().length);
    if (!this.acceptKey(key, keyOffset)) return;
    const problemOffset = value === '' ? lineOffset + colon : valueOffset;
    if (this.acceptValue(key, value, problemOffset) && key === 'id') {
      this.ids.push({ id: value, position: this.at(keyOffset), isAnchor: false });
    }
  }

  private acceptKey(key: string, offset: number): boolean {
    const problem = this.keyProblem(key);
    if (problem === null) {
      this.seen.add(key);
      return true;
    }
    this.report('SECTION_METADATA_KEY', this.at(offset), problem.message, problem.fix, { component: SECTION_METADATA_BLOCK, field: key });
    return false;
  }

  private keyProblem(key: string): { message: string; fix: string } | null {
    if (!KEY_PATTERN.test(key)) {
      return { message: `Invalid section key ${JSON.stringify(key)}.`, fix: 'A key starts with a lowercase Latin letter and has only lowercase letters, digits and `-`.' };
    }
    if (this.seen.has(key)) {
      return { message: `The section key "${key}" is used twice.`, fix: 'Keep one. Several styles go on one line: `style: dark wide`.' };
    }
    if (this.seen.size >= SECTION_LIMITS.keys) {
      return { message: `A section has at most ${SECTION_LIMITS.keys} keys, counting \`style\` and \`id\`.`, fix: 'Remove a key.' };
    }
    return null;
  }

  private acceptValue(key: string, value: string, offset: number): boolean {
    const problem = this.valueProblem(key, value);
    if (problem !== null) {
      this.report('SECTION_METADATA_VALUE', this.at(offset), problem.message, problem.fix, { component: SECTION_METADATA_BLOCK, field: key });
      return false;
    }
    if (key === 'id') this.values.id = value;
    else if (key === 'style') this.values.style = value.split(/ +/).join(' ');
    else this.values.others.set(key, value);
    return true;
  }

  private valueProblem(key: string, value: string): { message: string; fix: string } | null {
    if (value === '') return { message: `The section key "${key}" has no value.`, fix: 'Write a value after the colon, or remove the line.' };
    if ([...value].length > SECTION_LIMITS.valueLength) return { message: `The value of "${key}" is longer than ${SECTION_LIMITS.valueLength} characters.`, fix: 'Shorten it.' };
    if (key === 'id' && !OPTION_ID_PATTERN.test(value)) {
      return { message: `Invalid section id ${JSON.stringify(value)}.`, fix: 'An ID starts with a letter and has only letters, digits, `_` and `-` (at most 64).' };
    }
    if (key === 'style' && !value.split(/ +/).every((word) => STYLE_WORD_PATTERN.test(word))) {
      return { message: `Invalid section style ${JSON.stringify(value)}.`, fix: 'A style is one or more words of lowercase Latin letters, digits and `-`, each starting with a letter.' };
    }
    return null;
  }
}

/**
 * Removes separators and metadata from the root children and returns the page's sections.
 * The children of an open block stay as they are: extractSiteBlocks and its field checks read them.
 */
export function readSections(tree: Root, text: string, anchors: readonly HeadingAnchor[], report: SectionReport): SectionLayout {
  const kept: RootContent[] = [];
  const ids: SectionId[] = [];
  const finished: SectionState[] = [];
  const children = tree.children;
  let current = newSection(0, null);
  let isInsideBlock = false;

  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    const marker = blockMarkerOf(child, text);
    if (isInsideBlock) {
      if (marker?.kind === 'close') isInsideBlock = false;
      kept.push(child);
      continue;
    }
    if (marker?.kind === 'open' && marker.name === SECTION_METADATA_BLOCK) {
      index = readMetadataBlock(children, index, marker.word, current, { text, report, ids });
      continue;
    }
    if (isMalformedMarker(child, marker !== null, text)) {
      report('SECTION_METADATA_MALFORMED', positionOf(child), 'The `:::section-metadata` marker must be alone on its line, at the start of the line.', 'Put blank lines around each marker, as for every block.', { component: SECTION_METADATA_BLOCK });
      current.metadataMarker ??= child;
      continue;
    }
    if (isSeparator(child, text)) {
      finishSection(current, child, report);
      finished.push(current);
      current = newSection(offsetsOf(child).end, child);
      continue;
    }
    reportProbableSeparator(child, text, report);
    if (marker?.kind === 'open') isInsideBlock = true;
    const rendersNothing = child.type === 'yaml' || child.type === 'definition' || marker?.kind === 'close';
    if (!rendersNothing) current.hasContent = true;
    kept.push(child);
  }
  finishSection(current, null, report);
  finished.push(current);
  tree.children = kept;
  checkIdNamespace(ids, anchors, report);
  return layoutOf(finished);
}

function isMalformedMarker(node: Nodes, isExactMarker: boolean, text: string): boolean {
  if (isExactMarker || node.type !== 'paragraph') return false;
  const { start, end } = offsetsOf(node);
  return MALFORMED_MARKER_PATTERN.test(text.slice(start - (node.position?.start.column ?? 1) + 1, end));
}

function reportProbableSeparator(node: Nodes, text: string, report: SectionReport): void {
  const underline = setextUnderline(node, text);
  if (underline) {
    report('SECTION_SETEXT_HEADING', underline, 'This `---` directly under a line of text makes that line a heading; it does not start a section.', 'For a section, add a blank line above the `---`.');
  } else if (isDashRule(node, text)) {
    report('SECTION_RULE_NOT_SEPARATOR', positionOf(node), 'This rule of dashes is a horizontal line; only `---` alone on its line starts a section.', 'For a section write exactly `---`; for a line write `***`.');
  }
}

/** Handles the block opened at `index`; returns the index of the last child it consumed. */
function readMetadataBlock(children: readonly RootContent[], index: number, word: string, section: SectionState, context: { text: string; report: SectionReport; ids: SectionId[] }): number {
  const { text, report } = context;
  const opener = children[index];
  const closer = metadataCloser(children, index, text);
  const extra = { component: SECTION_METADATA_BLOCK };
  const fix = 'Write `key: value` lines, one paragraph between the `:::section-metadata` and `:::` markers.';
  if (closer === -1) {
    report('SECTION_METADATA_MALFORMED', positionOf(opener), 'The `:::section-metadata` block is not closed.', 'Add a line with only `:::` after the lines, with a blank line above it.', extra);
    section.metadataMarker ??= opener;
    return index;
  }
  const isFirstInSection = section.metadataMarker === null && !section.hasContent;
  if (word !== '') {
    report('SECTION_METADATA_MALFORMED', positionOf(opener), '`:::section-metadata` takes nothing after its name.', fix, extra);
  } else if (!isFirstInSection) {
    report('SECTION_METADATA_POSITION', positionOf(opener), section.metadataMarker ? 'This section already has a metadata block.' : 'Section metadata must be the first thing in its section.', section.metadataMarker ? 'Keep one metadata block in each section.' : 'Move it to the start of the section.', extra);
  } else {
    readMetadataBody(children.slice(index + 1, closer), opener, section, context, fix);
  }
  section.metadataMarker ??= opener;
  return closer;
}

function readMetadataBody(body: readonly RootContent[], opener: Nodes, section: SectionState, { text, report, ids }: { text: string; report: SectionReport; ids: SectionId[] }, fix: string): void {
  const extra = { component: SECTION_METADATA_BLOCK };
  if (body.length === 0) {
    report('SECTION_METADATA_MALFORMED', positionOf(opener), 'The `:::section-metadata` block is empty.', 'Add `key: value` lines, or remove the block.', extra);
    return;
  }
  const offending = body.find((node) => node.type !== 'paragraph') ?? body[1];
  if (offending) {
    report('SECTION_METADATA_MALFORMED', positionOf(offending), 'Section metadata holds exactly one paragraph of `key: value` lines and nothing else.', fix, extra);
    return;
  }
  const reader = new MetadataReader(text, report, ids);
  reader.readParagraph(body[0] as Paragraph);
  section.metadata = reader.values;
}

/**
 * Reports a section without content. An empty one (a leading or trailing `---`, two in a row) is a warning
 * and is not rendered (be lenient, just do not draw it); one with only metadata stays an
 * error (SECTION_METADATA_ONLY): its `id` or `style` was meant for content that is not there.
 */
function finishSection(section: SectionState, nextSeparator: Nodes | null, report: SectionReport): void {
  if (section.hasContent) return;
  const at = nextSeparator ?? section.opener ?? section.metadataMarker;
  if (at === null) return; // a page with no content at all: the heading check reports it
  if (section.metadataMarker) {
    report('SECTION_METADATA_ONLY', positionOf(at), 'This section has only metadata and no content.', 'Add content to the section, or remove its metadata and the extra `---`.');
    return;
  }
  report('SECTION_EMPTY', positionOf(at), 'This section is empty; it is skipped.', 'Nothing has to be done; remove the extra `---` to silence this.');
}

function comparePositions(a: SectionId, b: SectionId): number {
  return a.position.line - b.position.line || a.position.column - b.position.column;
}

function checkIdNamespace(ids: readonly SectionId[], anchors: readonly HeadingAnchor[], report: SectionReport): void {
  const anchorIds: SectionId[] = anchors.map((anchor) => ({ ...anchor, isAnchor: true }));
  const firstAt = new Map<string, SourcePosition>();
  for (const occurrence of [...ids, ...anchorIds].sort(comparePositions)) {
    const first = firstAt.get(occurrence.id);
    if (!first) {
      firstAt.set(occurrence.id, occurrence.position);
      continue;
    }
    const extra = occurrence.isAnchor ? {} : { component: SECTION_METADATA_BLOCK, field: 'id' };
    report('SECTION_ID_DUPLICATE', occurrence.position, `The ID "${occurrence.id}" is already used on line ${first.line}.`, 'Section IDs and heading anchors share one namespace: give this one another ID.', extra);
  }
}

// Sections without content and without metadata (SECTION_EMPTY) are not rendered; one is kept when no
// section has content, so that a page always has its one wrapper.
function layoutOf(all: readonly SectionState[]): SectionLayout {
  const shown = all.filter((section) => section.hasContent || section.metadataMarker !== null);
  const sections = shown.length > 0 ? shown : all.slice(0, 1);
  const attributeNames = new Set<string>();
  const layout: PageSection[] = [];
  for (const section of sections) {
    const properties = wrapperProperties(section.metadata);
    for (const name of Object.keys(properties)) if (name.startsWith('data-section-')) attributeNames.add(name);
    layout.push({ startOffset: section.startOffset, properties });
  }
  return { sections: layout, attributeNames: [...attributeNames] };
}

/** The last step before rendering: puts the root children into their section wrappers. */
export function wrapInSections(tree: Root, layout: SectionLayout): void {
  const wrappers: PageSectionNode[] = layout.sections.map((section) => ({ type: 'pageSection', data: { properties: section.properties }, children: [] }));
  for (const child of tree.children) {
    const start = offsetsOf(child).start;
    let owner = 0;
    while (owner + 1 < layout.sections.length && layout.sections[owner + 1].startOffset <= start) owner += 1;
    wrappers[owner].children.push(child);
  }
  tree.children = wrappers as unknown as RootContent[];
}
