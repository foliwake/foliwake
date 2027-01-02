// The mark of a closed block: `:::explanation {access=club.read}` is for a reader who holds the right of the site
// (`readers` in site.yaml), and `:::invite {access=!club.read}` for everybody else.
//
// A mark that is not understood must stop the page: its block would otherwise go out for everybody. On a site with
// `readers` a mark is looked for anywhere in the source (access-signs.ts), and each one is read on the opening line of a
// block or refused. On every other site only the end of an opening line is reserved for it. A page that its source made
// of a document takes no mark at all: the source escapes the words of the document, so none could be read.
import type { Root } from 'mdast';
import type { ReadersSetting } from '@foliwake/release-formats/readers-setting';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import { type AccessSign, accessSigns, isOnlyTold, isRightWord } from './access-signs.js';
import { blockOpenerOf, markerTextOf } from './block-opener.js';
import { SECTION_METADATA_BLOCK } from './pack.js';
import type { Report } from './page-walk.js';
import { blockMarkerOf, sourceOf } from './site-blocks.js';
import { foldSource } from './source-fold.js';
import { type WrittenText, documentTexts, sourceText } from './written-text.js';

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
  /** Whether its source made the page of a document, and it is not the file an author wrote. */
  isConverted: boolean;
  report: Report;
}

/** The opening lines of a text with what every site reserves for a mark. */
function reservedMarks({ text, code, position }: WrittenText): AccessSign[] {
  if (!text.includes('{access')) return [];
  let start = 0;
  return text.split(/(\r\n|\n|\r)/).flatMap((source, index) => {
    const at = start;
    start += source.length;
    const marker = markerTextOf(source);
    if (marker === null || !RESERVED.test(marker.text)) return [];
    const offset = at + marker.column - 1;
    if (code.some((span) => span.start <= offset && offset < span.end)) return [];
    const place = { line: index / 2 + 1, column: marker.column }; // every second part is a line break
    return [{ text: marker.text, position: position ?? place, onOpener: true, inCode: false, isMark: true }];
  });
}

/** The lines of a page with a mark, for whoever cannot carry one. */
export const linesWithMarks = (tree: Root, text: string): number[] =>
  reservedMarks(sourceText(tree, text)).map(({ position }) => position.line);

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

const AS_TEXT = 'To show the line as text, write `\\:::` and `\\{access=…}`, outside code.';
const MARK_AS_TEXT = 'To show it as text, write `\\{access=…}`, outside code.';
const IN_CODE = ' It stands in code, and a site with `readers` cannot show a mark there.';

const codeHint = ({ inCode }: AccessSign): string => (inCode ? IN_CODE : '');

/** The blocks a page reads, by the line that opens them. */
function openedBlocks({ tree, text }: MarkedPage): Map<number, string> {
  const opened = new Map<number, string>();
  for (const child of tree.children) {
    const marker = blockMarkerOf(child, text);
    if (marker?.kind === 'open' && child.position) opened.set(child.position.start.line, marker.name);
  }
  return opened;
}

/** A mark that is not on the opening line of a block. `right` null: the page has no blocks that could be closed. */
function refuseStray(sign: AccessSign, right: string | null, report: Report): null {
  const message =
    `\`${shown(sign.text)}\` closes nothing here, so what it is meant for would be shown to everybody.` +
    codeHint(sign);
  const place = `Put the mark at the end of the line that opens a block: \`:::name {access=${right}}\`. `;
  report('ACCESS_MARK_UNREAD', sign.position, message, `${right === null ? '' : place}${MARK_AS_TEXT}`);
  return null;
}

/** What looks like a mark in code: the page shows it. */
function warnShown(sign: AccessSign, report: Report): void {
  const message = `\`${shown(sign.text)}\` stands in code, so the page shows it to everybody and it closes nothing.`;
  const fix = 'If it was meant to close a block, end the code above it. If it is an example, leave it.';
  report('ACCESS_MARK_AS_TEXT', sign.position, message, fix);
}

function refuseInDocument({ position }: AccessSign, report: Report): void {
  const message =
    'This text of a document has the mark of a closed block, `{access=…}`, or what looks like one. A block of a ' +
    'document cannot be closed for some readers, so what it is meant for would be shown to everybody.';
  report('ACCESS_UNSUPPORTED', position, message, 'Remove the mark, or keep the page in Markdown.');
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

/** `access` as a key of the front matter or of a section: it would close nothing, and its author believes it does. */
function reportAccessKeys({ tree, text, fields, report }: MarkedPage): void {
  const fix = 'Put the mark on the blocks: `:::name {access=…}`.';
  if (fields !== undefined && Object.hasOwn(fields, 'access')) {
    const message = 'The front matter key `access` closes nothing: only blocks can be closed.';
    report('ACCESS_UNSUPPORTED', { line: 1, column: 1 }, message, fix, { field: 'access' });
  }
  let inMetadata = false;
  for (const child of tree.children) {
    const marker = blockMarkerOf(child, text);
    if (marker !== null) inMetadata = marker.kind === 'open' && marker.name === SECTION_METADATA_BLOCK;
    else if (inMetadata && child.position && ACCESS_KEY.test(sourceOf(child, text))) {
      const { line, column } = child.position.start;
      const message = 'The section key `access` closes nothing: only blocks can be closed.';
      report('ACCESS_UNSUPPORTED', { line, column }, message, fix, { component: SECTION_METADATA_BLOCK });
    }
  }
}

/** What looks like a mark on a page, by the rule of its site. */
function signsOf({ tree, text, readers, isConverted }: MarkedPage): AccessSign[] {
  const texts = isConverted ? documentTexts(tree) : [sourceText(tree, text)];
  return texts.flatMap((written) => (readers ? accessSigns(written, readers.right) : reservedMarks(written)));
}

/** Refuses the marks of a page that can have none, each with the way out; false: it can. */
function refuseAll(marks: readonly AccessSign[], { dialect, readers, isConverted, report }: MarkedPage): boolean {
  const first = marks.find(({ onOpener }) => onOpener);
  if (isConverted) {
    for (const mark of marks) refuseInDocument(mark, report);
  } else if (dialect !== 'blocks-v3' && first !== undefined) {
    const message = `Blocks can be closed on pages with \`authoring: blocks-v3\` only; this page has ${dialect ?? 'none'}.`;
    const fix = `Add \`authoring: blocks-v3\` to the front matter of the page. ${AS_TEXT}`;
    report('ACCESS_UNSUPPORTED', first.position, message, fix);
  } else if (dialect !== 'blocks-v3') {
    for (const mark of marks) refuseStray(mark, null, report);
  } else if (readers === undefined) {
    const message = 'The page closes a block, and the site code it is built with has no `readers` in its site.yaml.';
    const fix =
      'Release code with `readers: { right: … }` in site.yaml first, then mark the blocks; or build the pages and the ' +
      `code together with \`migration prepare\`. ${AS_TEXT}`;
    report('ACCESS_NOT_CONFIGURED', marks[0].position, message, fix);
  } else return false;
  return true;
}

/** The marks of a page; null when it has none, or when they are refused, which is reported as errors. */
export function readPageAccess(page: MarkedPage): PageAccess | null {
  const { readers, report } = page;
  if (readers !== undefined) reportAccessKeys(page);
  const signs = signsOf(page);
  for (const sign of signs.filter(isOnlyTold)) warnShown(sign, report);
  const marks = signs.filter((sign) => !isOnlyTold(sign));
  if (marks.length === 0 || refuseAll(marks, page) || readers === undefined) return null;

  const opened = openedBlocks(page);
  const inverse = new Map<number, boolean>();
  for (const mark of marks) {
    const read = readMark(mark, opened, readers.right, report);
    if (read !== null) inverse.set(mark.position.line, read);
  }
  if (inverse.size < marks.length) return null;
  if (![...inverse.values()].includes(false)) {
    const message = `Every mark of this page is \`{access=!${readers.right}}\`, and no block is closed.`;
    const fix = `Close a block with \`{access=${readers.right}}\`, or remove the marks.`;
    report('ACCESS_ONLY_INVERSE', marks[0].position, message, fix);
    return null;
  }
  return { right: readers.right, inverse };
}
