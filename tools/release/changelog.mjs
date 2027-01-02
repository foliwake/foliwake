// CHANGELOG.md as the release reads it: `## 1.2.3 (2027-01-12)`, the newest first, each with the headings it needs.
// `## 1.2.3 (not released)` names a number that was given up. `## Unreleased` may stand above them all.
//
// A heading decides what servers are told, so every line that could be one for Markdown and is not written plainly is
// refused, here and in the text of a section.

export const HEADINGS = ['Breaking', 'Update order', 'Security', 'New', 'Fixed'];

const PART = '(?:0|[1-9]\\d{0,5})';
const NUMBER = `${PART}\\.${PART}\\.${PART}`;
const TITLE = new RegExp(`^(${NUMBER}) \\((\\d{4}-\\d{2}-\\d{2}|not released)\\)$`);
const NOT_RELEASED = 'not released';

export const isNumber = (text) => new RegExp(`^${NUMBER}$`).test(text);

/** Below 0 when `a` is the lower number. */
export function compareNumbers(a, b) {
  const [left, right] = [a, b].map((text) => text.split('.').map(Number));
  const at = left.findIndex((part, index) => part !== right[index]);
  return at === -1 ? 0 : left[at] - right[at];
}

/** `1.2` of `1.2.3`. */
export const lineOf = (number) => number.split('.').slice(0, 2).join('.');

function isDate(text) {
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

const FENCE = /^(`{3,}|~{3,})(.*)$/;
const PLAIN_HEADING = /^#{2,3} \S/;
/** `##Title`, ` ## Title`, `- ## Title`, `> ## Title`. A line may begin with `#123`. */
const LIKE_A_HEADING = /^\s*##|^(?:[\s>]|[-*+]\s|\d+[.)]\s)*#{1,6}(?:\s|$)/;
const UNDERLINE = /^\s*(?:=+|-+)\s*$/;
const NESTED_FENCE = /^(?:[\s>]|[-*+]\s|\d+[.)]\s)+(?:`{3}|~{3})/;
const HTML = /^\s*<(?!https?:)/;

/** Why nobody could be sure what Markdown makes of a line outside a block of code; null when it is plain. */
function ambiguityOf(line, before) {
  if (PLAIN_HEADING.test(line)) return null;
  if (LIKE_A_HEADING.test(line)) return 'write a heading as "## …" or "### …" at the start of the line';
  if (UNDERLINE.test(line) && before.trim() !== '') return 'an underlined heading is not read: write "### …"';
  if (NESTED_FENCE.test(line)) return 'begin a block of code at the start of the line';
  return HTML.test(line) ? 'HTML is not read' : null;
}

/** The fence that is open after this line; null: none. */
function fenceAfter(open, line) {
  const [, marks, rest] = FENCE.exec(line) ?? [];
  if (!marks) return open;
  if (open === null) return marks[0] === '`' && rest.includes('`') ? null : marks;
  const isEnd = marks[0] === open[0] && marks.length >= open.length && rest.trim() === '';
  return isEnd ? null : open;
}

/** `{ line, isCode }` of every line. The first one may be the title of the file. */
function linesOf(text) {
  let open = null;
  let before = '';
  const lines = text.split(/\r\n|\n|\r/).map((line, index) => {
    const wasOpen = open !== null;
    open = fenceAfter(open, line);
    const isCode = wasOpen || open !== null;
    const isTitle = index === 0 && line.startsWith('# ');
    const wrong = isCode || isTitle ? null : ambiguityOf(line, before);
    if (wrong) throw new Error(`CHANGELOG.md, line ${index + 1}: "${line}": ${wrong}.`);
    before = isCode ? '' : line;
    return { line, isCode };
  });
  if (open !== null) throw new Error(`CHANGELOG.md: a block of code (${open}) has no end.`);
  return lines;
}

const textOf = (lines) =>
  lines
    .map(({ line }) => line)
    .join('\n')
    .trim();

/** The parts that begin with a heading of `level`. What stands before the first one is left out. */
function partsOf(lines, level) {
  const mark = `${'#'.repeat(level)} `;
  const parts = [];
  for (const each of lines) {
    const isHeading = !each.isCode && each.line.startsWith(mark);
    if (isHeading) parts.push({ title: each.line.slice(mark.length).trim(), lines: [] });
    else parts.at(-1)?.lines.push(each);
  }
  return parts;
}

function headingsOf(number, lines) {
  const wrong = (what) => new Error(`CHANGELOG.md: ${number} ${what}.`);
  if (!textOf(lines).startsWith('### ')) {
    throw wrong(`does not begin with a heading (### ${HEADINGS.join(', ### ')})`);
  }
  const parts = partsOf(lines, 3);
  const titles = parts.map(({ title }) => title);
  const isRight = titles.join() === HEADINGS.filter((heading) => titles.includes(heading)).join();
  if (!isRight) throw wrong(`has other headings than ${HEADINGS.join(', ')}, or in another order`);
  const empty = parts.find((part) => textOf(part.lines) === '');
  if (empty) throw wrong(`says nothing under "${empty.title}"`);
  return titles;
}

/** A number that was given up. Its notes must stand in a later release, or nobody would hear of them. */
function givenUp(number, lines) {
  if (partsOf(lines, 3).length > 0) {
    const how = 'move its headings into the release that has the changes';
    throw new Error(`CHANGELOG.md: ${number} is not released: ${how}.`);
  }
  return { number, isGivenUp: true };
}

function sectionOf({ title, lines }) {
  const [, number, date] = TITLE.exec(title) ?? [];
  if (number && date === NOT_RELEASED) return givenUp(number, lines);
  if (!number || !isDate(date)) throw new Error(`CHANGELOG.md: "${title}" is not a title like "1.2.3 (2027-01-12)".`);
  const headings = headingsOf(number, lines);
  return {
    number,
    isGivenUp: false,
    date,
    notes: textOf(lines),
    security: headings.includes('Security'),
    breaking: headings.includes('Breaking'),
  };
}

/** The numbered sections, the newest first. Anything that is not well formed is an error that says where. */
export function parseChangelog(text) {
  const parts = partsOf(linesOf(text), 2);
  if (parts[0]?.title === 'Unreleased') parts.shift();
  const sections = parts.map(sectionOf);
  sections.slice(1).forEach(({ number }, index) => {
    const above = sections[index].number;
    if (compareNumbers(above, number) <= 0) throw new Error(`CHANGELOG.md: ${above} stands above ${number}.`);
  });
  return sections;
}
