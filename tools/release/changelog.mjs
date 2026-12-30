// CHANGELOG.md as the release reads it: `## 1.2.3 (2027-01-12)`, the newest first, each with the headings it needs.
// `## Unreleased` may stand above them and is never released.

export const HEADINGS = ['Breaking', 'Update order', 'Security', 'New', 'Fixed'];

const PART = '(?:0|[1-9]\\d{0,5})';
const NUMBER = `${PART}\\.${PART}\\.${PART}`;
const TITLE = new RegExp(`^(${NUMBER}) \\((\\d{4}-\\d{2}-\\d{2})\\)$`);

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

/** The parts that begin with a heading of `level`. What stands before the first one is left out. */
function partsOf(text, level) {
  const mark = `${'#'.repeat(level)} `;
  const parts = [];
  for (const line of text.split('\n')) {
    if (line.startsWith(mark)) parts.push({ title: line.slice(mark.length).trim(), lines: [] });
    else parts.at(-1)?.lines.push(line);
  }
  return parts.map(({ title, lines }) => ({ title, text: lines.join('\n').trim() }));
}

function headingsOf(number, notes) {
  const wrong = (what) => new Error(`CHANGELOG.md: ${number} ${what}.`);
  if (!notes.startsWith('### ')) throw wrong(`does not begin with a heading (### ${HEADINGS.join(', ### ')})`);
  const parts = partsOf(notes, 3);
  const titles = parts.map(({ title }) => title);
  const isRight = titles.join() === HEADINGS.filter((heading) => titles.includes(heading)).join();
  if (!isRight) throw wrong(`has other headings than ${HEADINGS.join(', ')}, or in another order`);
  const empty = parts.find(({ text }) => text === '');
  if (empty) throw wrong(`says nothing under "${empty.title}"`);
  return titles;
}

function sectionOf({ title, text }) {
  const [, number, date] = TITLE.exec(title) ?? [];
  if (!number || !isDate(date)) throw new Error(`CHANGELOG.md: "${title}" is not a title like "1.2.3 (2027-01-12)".`);
  const headings = headingsOf(number, text);
  return {
    number,
    date,
    notes: text,
    security: headings.includes('Security'),
    breaking: headings.includes('Breaking'),
  };
}

/** The numbered sections, the newest first. Anything that is not well formed is an error that says where. */
export function parseChangelog(text) {
  const parts = partsOf(text.replaceAll('\r\n', '\n'), 2);
  if (parts[0]?.title === 'Unreleased') parts.shift();
  const sections = parts.map(sectionOf);
  sections.slice(1).forEach(({ number }, index) => {
    const above = sections[index].number;
    if (compareNumbers(above, number) <= 0) throw new Error(`CHANGELOG.md: ${above} stands above ${number}.`);
  });
  return sections;
}
