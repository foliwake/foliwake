// The mark of a closed block: `:::explanation {access=club.read}` is for a reader who holds the right of the site
// (`readers` in site.yaml), and `:::invite {access=!club.read}` for everybody else.
//
// A mark that is not understood must stop the page: its block would otherwise go out for everybody. On a site with
// `readers` a mark is looked for anywhere in the source (access-signs.ts), and each one is read on the opening line of a
// block or refused. On every other site only the end of an opening line is reserved for it.
import type { Nodes, Root } from 'mdast';
import { visitParents } from 'unist-util-visit-parents';
import type { ReadersSetting } from '@foliwake/release-formats/readers-setting';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { type AccessSign, type Span, accessSigns, isRightWord } from './access-signs.js';
import { blockOpenerOf, markerTextOf } from './block-opener.js';
import { SECTION_METADATA_BLOCK } from './pack.js';
import type { Report } from './page-walk.js';
import { blockMarkerOf, sourceOf } from './site-blocks.js';
import { foldSource } from './source-fold.js';

const LINE_BREAK = /\r\n|\n|\r/;
const MARK = /^\{access=(!?)([^{}!\s]+)\}$/;
const NAME = /^:+[ \t]*([a-z][a-z0-9-]*)/;
/** A mark on every site: a last word that begins with `{access`, or one glued to the block's name. */
const RESERVED = /[ \t]\{access\S*[ \t]*$|^:+[ \t]*[a-z][a-z0-9-]*\{access/;
/** Of a line that is quoted in a message, or repaired for it, at most this many characters are looked at. */
const SHOWN_MAX = 200;
const ACCESS_KEY = /^[ \t]*access[ \t]*:/m;

/** What a page with marks is made of: `inverse` by the source line of each marked block. */
export interface PageAccess {
  right: string;
  inverse: ReadonlyMap<number, boolean>;
}

/** The parts of a page that its marks are read from, before anything is taken out of its tree. */
export interface MarkedPage {
  tree: Root;
  text: string;
  dialect: string | null;
  /** The page fields of its front matter. */
  fields: Readonly<Record<string, unknown>> | undefined;
  /** The setting of the code the page is compiled with; absent: a site without closed blocks. */
  readers: ReadersSetting | undefined;
  report: Report;
}

/** The lines that show their text as it is on a site without closed blocks: code, and the front matter. */
function literalLines(tree: Root): Set<number> {
  const lines = new Set<number>();
  visitParents(tree, ({ type, position }: Nodes) => {
    if (!position || (type !== 'code' && type !== 'inlineCode' && type !== 'yaml')) return;
    // Inline code may begin after a marker on its own line.
    const first = type === 'inlineCode' ? position.start.line + 1 : position.start.line;
    for (let line = first; line <= position.end.line; line += 1) lines.add(line);
  });
  return lines;
}

/** Where the opening lines of a page have what every site reserves for a mark. */
function reservedMarks(tree: Root, text: string): SourcePosition[] {
  if (!text.includes('{access')) return [];
  const found = text.split(LINE_BREAK).flatMap((source, index) => {
    const marker = markerTextOf(source);
    return marker !== null && RESERVED.test(marker.text) ? [{ line: index + 1, column: marker.column }] : [];
  });
  if (found.length === 0) return [];
  const literal = literalLines(tree);
  return found.filter(({ line }) => !literal.has(line));
}

/** The lines of a page with a mark, for whoever cannot carry one. */
export const linesWithMarks = (tree: Root, text: string): number[] => reservedMarks(tree, text).map(({ line }) => line);

const shown = (text: string): string => {
  const line = text.trim();
  return line.length > SHOWN_MAX ? `${line.slice(0, SHOWN_MAX)}…` : line;
};

/** The line as it should be: what can be read of it, with the right of the site. */
function repaired(line: string, right: string): string {
  const name = NAME.exec(line)?.[1] ?? 'name';
  const sign = /[{=][^}]*!/.test(foldSource(line).text) ? '!' : '';
  return `:::${name}${blockWordOf(line, name, right)} {access=${sign}${right}}`;
}

function blockWordOf(line: string, name: string, right: string): string {
  const rest = line.slice(line.indexOf(name) + name.length);
  const word = /^[ \t]+([^\s{}]+)(?=[ \t]|$)/.exec(rest)?.[1];
  return word === undefined || isRightWord(word, right) ? '' : ` ${word}`;
}

const howToWrite = (line: string, right: string): string =>
  `Write \`${repaired(shown(line), right)}\` at the start of a line, outside lists and quotes, with a blank line before ` +
  'and after it.';

const AS_TEXT =
  'To show the line as text, write `\\:::` and `\\{access=…}`, or put it into a code fence that is closed.';
const MARK_AS_TEXT =
  'To show it as text, write `\\{access=…}`, or put it into inline code or a code fence that is closed.';
const IN_OPEN_CODE =
  ' It stands in indented code, or in a code fence of a page that has one without a closing line: end every code ' +
  'fence with a line of its own, as long as its first one.';

const codeHint = ({ inOpenCode }: AccessSign): string => (inOpenCode ? IN_OPEN_CODE : '');

/** The blocks a page reads, by the line that opens them. */
function openedBlocks({ tree, text }: MarkedPage): Map<number, string> {
  const opened = new Map<number, string>();
  for (const child of tree.children) {
    const marker = blockMarkerOf(child, text);
    if (marker?.kind === 'open' && child.position) opened.set(child.position.start.line, marker.name);
  }
  return opened;
}

/** A mark that is not on the opening line of a block. */
function refuseStray(sign: AccessSign, right: string, report: Report): null {
  const message =
    `\`${shown(sign.text)}\` closes nothing here, so what it is meant for would be shown to everybody.` +
    codeHint(sign);
  const fix = `Put the mark at the end of the line that opens a block: \`:::name {access=${right}}\`. ${MARK_AS_TEXT}`;
  report('ACCESS_MARK_UNREAD', sign.position, message, fix);
  return null;
}

/** One mark of a page: whether it is the inverse one; null when it is refused, which is reported. */
function readMark(
  line: AccessSign,
  opened: ReadonlyMap<number, string>,
  right: string,
  report: Report,
): boolean | null {
  if (!line.onOpener) return refuseStray(line, right, report);
  const opener = blockOpenerOf(line.text);
  const mark = opener === null || opener.word.includes('{') ? null : MARK.exec(opener.mark ?? '');
  const component = opener?.name ?? null;
  const refuse = (code: string, message: string, fix: string): null => {
    report(code, line.position, message, fix, { component });
    return null;
  };
  if (opener === null || mark === null) {
    const message = `This mark cannot be read: \`${shown(line.text)}\`.${codeHint(line)}`;
    return refuse('ACCESS_MARK_INVALID', message, `${howToWrite(line.text, right)} ${AS_TEXT}`);
  }
  if (!opened.has(line.position.line)) {
    const message = `\`${shown(line.text)}\` opens no block here, so its content would be shown to everybody.${codeHint(line)}`;
    return refuse('ACCESS_MARK_UNREAD', message, `${howToWrite(line.text, right)} ${AS_TEXT}`);
  }
  if (opener.name === SECTION_METADATA_BLOCK) {
    return refuse('ACCESS_UNSUPPORTED', 'A section cannot be closed.', 'Put the mark on each block of the section.');
  }
  if (mark[2] !== right) {
    const message = `\`${mark[2]}\` is not the right of this site, which is \`${right}\` (\`readers\` in site.yaml).`;
    return refuse('ACCESS_RIGHT_UNKNOWN', message, howToWrite(line.text, right));
  }
  return mark[1] === '!';
}

/**
 * `access` as a key of the front matter or of a section: it would close nothing, and its author believes it does. Returns
 * the places that are told.
 */
function reportAccessKeys({ tree, text, fields, report }: MarkedPage): Span[] {
  const fix = 'Put the mark on the blocks: `:::name {access=…}`.';
  if (fields !== undefined && Object.hasOwn(fields, 'access')) {
    const message = 'The front matter key `access` closes nothing: only blocks can be closed.';
    report('ACCESS_UNSUPPORTED', { line: 1, column: 1 }, message, fix, { field: 'access' });
  }
  const told: Span[] = [];
  let inMetadata = false;
  for (const child of tree.children) {
    const marker = blockMarkerOf(child, text);
    if (marker !== null) inMetadata = marker.kind === 'open' && marker.name === SECTION_METADATA_BLOCK;
    else if (inMetadata && child.position && ACCESS_KEY.test(sourceOf(child, text))) {
      const { start, end } = child.position;
      const { line, column } = start;
      told.push({ start: start.offset ?? 0, end: end.offset ?? 0 });
      const message = 'The section key `access` closes nothing: only blocks can be closed.';
      report('ACCESS_UNSUPPORTED', { line, column }, message, fix, { component: SECTION_METADATA_BLOCK });
    }
  }
  return told;
}

/** Why no mark of the page can be read at all; null: they can. */
function pageRefusal({ dialect, readers }: MarkedPage): { code: string; message: string; fix: string } | null {
  if (dialect !== 'blocks-v3') {
    const message = `Blocks can be closed on pages with \`authoring: blocks-v3\` only; this page has ${dialect ?? 'none'}.`;
    return { code: 'ACCESS_UNSUPPORTED', message, fix: 'Add `authoring: blocks-v3` to the front matter of the page.' };
  }
  if (readers !== undefined) return null;
  const message = 'The page closes a block, and the site code it is built with has no `readers` in its site.yaml.';
  const fix =
    'Release code with `readers: { right: … }` in site.yaml first, then mark the blocks; or build the pages and the ' +
    `code together with \`migration prepare\`. ${AS_TEXT}`;
  return { code: 'ACCESS_NOT_CONFIGURED', message, fix };
}

/** The marks of a page; null when it has none, or when they are refused, which is reported as errors. */
export function readPageAccess(page: MarkedPage): PageAccess | null {
  const { tree, text, readers, report } = page;
  const refusal = pageRefusal(page);
  if (readers === undefined) {
    const [reserved] = reservedMarks(tree, text);
    if (reserved !== undefined && refusal !== null) report(refusal.code, reserved, refusal.message, refusal.fix);
    return null;
  }
  const lines = accessSigns({ tree, text, right: readers.right, told: reportAccessKeys(page) });
  if (lines.length === 0) return null;
  if (refusal !== null) {
    report(refusal.code, lines[0].position, refusal.message, refusal.fix);
    return null;
  }
  const opened = openedBlocks(page);
  const inverse = new Map<number, boolean>();
  for (const line of lines) {
    const read = readMark(line, opened, readers.right, report);
    if (read !== null) inverse.set(line.position.line, read);
  }
  if (inverse.size < lines.length) return null;
  if (![...inverse.values()].includes(false)) {
    const message = `Every mark of this page is \`{access=!${readers.right}}\`, and no block is closed.`;
    const fix = `Close a block with \`{access=${readers.right}}\`, or remove the marks.`;
    report('ACCESS_ONLY_INVERSE', lines[0].position, message, fix);
    return null;
  }
  return { right: readers.right, inverse };
}
