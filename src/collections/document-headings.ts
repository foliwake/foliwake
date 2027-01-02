// Titles of sections that are not read as headings (structured-content.md §5.7). A section reaches to the next heading,
// so a heading with a typing mistake puts its text into the field above it, and a private text into a public field.
// Markdown has many ways not to read a heading: this looks at each line as its author reads it, and where a line says
// the title of a section and is no heading, the document is refused.
import type { DocumentHeading } from '@foliwake/tabular-core';
import type { Code, Html, Nodes } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';

import { type FoldedSource, foldSource } from '../content/source-fold.js';
import type { CollectionMarkdown } from './document-markdown.js';

/** Why a document is refused, at a line. */
export interface HeadingProblem {
  line: number;
  message: string;
}

const LINE_BREAK = /\r\n|\n|\r/;
/** The signs that stand for `#` on a keyboard or in a font. */
const HASHES = /[№♯]/g;
const TAG = /<\/?[a-z][^<>]*>/gi;
const ANCHOR = /\{#[^{}]*\}/g;
const LINK = /(?<!!)\[([^[\]]*)\]\([^()]*\)/g;
const WORDS = /[\p{L}\p{N}]+/gu;
/** A sign that a mistake leaves before a title, or the number of a list item. */
const STRAY_WORD = /^(?:.|\d+)$/u;

const fold = (text: string): FoldedSource => foldSource(text.replace(HASHES, '#'));

const wordsOf = ({ text }: FoldedSource): string[] =>
  text.replace(TAG, '').replace(ANCHOR, '').replace(LINK, '$1').match(WORDS) ?? [];

/** A text by its letters and digits alone; a text without any by its signs. */
function keyOf(folded: FoldedSource): string {
  const words = wordsOf(folded);
  return words.length > 0 ? words.join('') : folded.text.replace(/[\s#>]/g, '');
}

interface Title {
  key: string;
  /** How its heading is written. */
  written: string;
}

const titleOf = ({ heading, depth = 1 }: DocumentHeading): Title => ({
  key: keyOf(fold(heading)),
  written: `${'#'.repeat(depth)} ${heading}`,
});

/** Whether one letter more, less, other or swapped with the next makes `a` of `b`. */
function isOneMistake(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let at = 0;
  while (at < a.length && a[at] === b[at]) at += 1;
  const [restA, restB] = [a.slice(at), b.slice(at)];
  const isSwapped =
    restA.slice(0, 2) === [...restB.slice(0, 2)].reverse().join('') && restA.slice(2) === restB.slice(2);
  return isSwapped || restA.slice(1) === restB.slice(1) || restA.slice(1) === restB || restA === restB.slice(1);
}

/** Titles this short are one letter away from too many words. */
const NEAR_MIN = 3;

/** The title that a heading says, or says with one typing mistake. */
function titleNear(key: string, titles: readonly Title[]): Title | undefined {
  return titles.find((title) => title.key === key || (title.key.length >= NEAR_MIN && isOneMistake(key, title.key)));
}

/** How to write the heading that an unknown one seems to mean; null: it is like none. */
export const headingMeant = (text: string, headings: readonly DocumentHeading[]): string | null =>
  titleNear(keyOf(fold(text)), headings.map(titleOf))?.written ?? null;

interface Line {
  /** From 1. */
  number: number;
  folded: FoldedSource;
  key: string;
}

/** The title that a line says, alone or behind one stray sign. */
function titleIn({ folded, key }: Line, titles: readonly Title[]): Title | undefined {
  const exact = titles.find((title) => title.key === key);
  if (exact || key === '') return exact;
  const [first = '', ...rest] = wordsOf(folded);
  return STRAY_WORD.test(first) ? titles.find((title) => title.key === rest.join('')) : undefined;
}

/** What follows the `#` that a line begins with, in lists, quotes and emphasis too; null: it does not, or `\#` does. */
function afterHashes({ text, escaped }: FoldedSource): string | null {
  const inside = text.replace(/^[\s>*+_~-]*(?:\d{1,9}[.)])?/, '').replace(/^[\s>*_~]*/, '');
  if (!inside.startsWith('#') || escaped.has(text.length - inside.length)) return null;
  return inside.replace(/^#+/, '');
}

const notRead = ({ written }: Title): string =>
  `this line reads like the heading \`${written}\`, and is not read as it, so the text below it would be in the field ` +
  `above. Write \`${written}\` on a line of its own, outside lists, quotes, code and comments`;
const GLUED =
  'a `#` directly before a word makes no heading. Write a space behind it, or `\\#` where the sign is meant';
const OPEN_FENCE = 'this code fence is never closed, so the headings below it are not read. Close it';
const OPEN_COMMENT = 'this comment is never closed, so the headings below it are not read. Close it with `-->`';

/** The lines that Markdown reads in a way of its own. */
interface LineKinds {
  /** Headings that divide no document: in a list or a quote, and underlined ones with `headingStyle: "atx"`. */
  headings: ReadonlySet<number>;
  /** Code and HTML. */
  raw: ReadonlySet<number>;
}

/** Why a line that is no heading is refused. */
function problemIn(line: Line, titles: readonly Title[], { headings, raw }: LineKinds): string | null {
  const title = titleIn(line, titles);
  if (title) return notRead(title);
  const rest = afterHashes(line.folded);
  if (rest === null && !headings.has(line.number)) return null;
  if (rest !== null && !raw.has(line.number) && /^\p{L}/u.test(rest)) return GLUED;
  const near = titleNear(line.key, titles);
  return near ? notRead(near) : null;
}

/** The lines of some nodes of the document. */
function linesOf(tree: Nodes, isWanted: (node: Nodes) => boolean): Set<number> {
  const lines = new Set<number>();
  visitParents(tree, (node: Nodes) => {
    if (!isWanted(node) || !node.position) return;
    for (let line = node.position.start.line; line <= node.position.end.line; line += 1) lines.add(line);
  });
  return lines;
}

const isRaw = ({ type }: Nodes): boolean => type === 'code' || type === 'html';

/** A line without the indentation and the signs of quotes around it. */
const unquoted = (line: string): string => line.replace(/^[ \t>]*/, '').trimEnd();

/** Whether a code block begins with a fence that nothing ends. */
function isOpenFence({ position }: Code, text: string): boolean {
  const [first = '', ...rest] = text.slice(position!.start.offset, position!.end.offset).split(LINE_BREAK);
  const fence = /^(?:`{3,}|~{3,})/.exec(first)?.[0];
  if (fence === undefined) return false;
  const last = unquoted(rest.at(-1) ?? '');
  return last.length < fence.length || last !== fence[0]!.repeat(last.length);
}

const isOpenComment = ({ value }: Html): boolean => value.lastIndexOf('<!--') > value.lastIndexOf('-->');

/** The first code fence or comment that is never closed. */
function openBlock(tree: Nodes, text: string): HeadingProblem | null {
  const found: HeadingProblem[] = [];
  visitParents(tree, (node: Nodes) => {
    const line = node.position?.start.line ?? 1;
    if (node.type === 'code' && isOpenFence(node, text)) found.push({ line, message: OPEN_FENCE });
    if (node.type === 'html' && isOpenComment(node)) found.push({ line, message: OPEN_COMMENT });
  });
  return found[0] ?? null;
}

/** The lines that are searched: all but the front matter and the headings. */
function searchedLines(text: string, { tree, sections }: CollectionMarkdown): Line[] {
  const own = linesOf(tree, ({ type }) => type === 'yaml');
  for (const { line, endLine } of sections) for (let each = line; each <= endLine; each += 1) own.add(each);
  const lines = text.split(LINE_BREAK).map((source, index) => ({ number: index + 1, source }));
  return lines
    .filter(({ number }) => !own.has(number))
    .map(({ number, source }) => {
      const folded = fold(source);
      return { number, folded, key: keyOf(folded) };
    });
}

/** The title that two lines say together: a line break divided it. */
function titleAcross(line: Line, next: Line | undefined, titles: readonly Title[]): Title | undefined {
  if (next?.number !== line.number + 1 || line.key === '' || next.key === '') return undefined;
  return titles.find(({ key }) => key === line.key + next.key);
}

/**
 * The first line of a document that reads like the heading of a section and is none, or else a code fence or a comment
 * that is never closed; null: there is none. `headings`: those of the document's language.
 */
export function lostHeading(
  text: string,
  parsed: CollectionMarkdown,
  headings: readonly DocumentHeading[],
): HeadingProblem | null {
  const titles = headings.map(titleOf).filter(({ key }) => key !== '');
  const kinds = { headings: linesOf(parsed.tree, ({ type }) => type === 'heading'), raw: linesOf(parsed.tree, isRaw) };
  const lines = searchedLines(text, parsed);
  for (const [index, line] of lines.entries()) {
    const message = problemIn(line, titles, kinds);
    if (message !== null) return { line: line.number, message };
    const divided = titleAcross(line, lines[index + 1], titles);
    if (divided) return { line: line.number, message: notRead(divided) };
  }
  return openBlock(parsed.tree, text);
}
