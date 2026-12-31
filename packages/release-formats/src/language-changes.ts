// What a publication changes for the pages that are one page in several languages (language-groups.ts): whose links
// are other ones afterwards, and which of its pages are left out. Both go by the paths that changed, with a lookup
// for each folder: the size of the site adds nothing.
import {
  type GroupReads,
  type LanguageGroup,
  type LeftOutReason,
  groupAt,
  headLinks,
  leftOutReason,
  placeOf,
  readerFacts,
} from './language-groups.js';
import type { LanguageFolder, LanguageSettings } from './language-settings.js';

/** What the page at `path` is sent with for this group: its links and what its code is told, as one text. */
function sentWith(settings: LanguageSettings, group: LanguageGroup, path: string): string {
  return JSON.stringify([headLinks(settings, group, path), readerFacts(group, path)]);
}

function pathsWithOtherLinks(settings: LanguageSettings, before: LanguageGroup, after: LanguageGroup): string[] {
  const paths = new Set([...before.members, ...after.members].map((member) => member.path));
  return [...paths].filter((path) => sentWith(settings, before, path) !== sentWith(settings, after, path));
}

/** The groups that the paths are in, each once, by what names them. */
function groupsOf(settings: LanguageSettings, paths: Iterable<string>): Set<string> {
  const rests = new Set<string>();
  for (const path of paths) {
    const place = placeOf(settings, path);
    if (place !== null) rests.add(place.rest);
  }
  return rests;
}

/**
 * The pages that are sent with other links or other facts after a change than before it, in path order: exactly the
 * ones a cache has to give up. `changed`: every path whose page came, went or is another one. Each of their groups is
 * worked out once before and once after. Both sides have the same settings and the same header and footer pages: other
 * code, and a page that becomes or stops being a header or footer, refresh every page anyway, before this is asked.
 */
export function pagesWithOtherLinks(
  settings: LanguageSettings,
  before: GroupReads,
  after: GroupReads,
  changed: Iterable<string>,
): string[] {
  const paths = new Set<string>();
  for (const rest of groupsOf(settings, changed)) {
    const differing = pathsWithOtherLinks(settings, groupAt(settings, rest, before), groupAt(settings, rest, after));
    for (const path of differing) paths.add(path);
  }
  return [...paths].sort();
}

/** The page at `path`, when it is in a folder and left out there: one lookup, as its own address is its place's. */
function leftOutAt(settings: LanguageSettings, reads: GroupReads, path: string) {
  const place = placeOf(settings, path);
  const page = place === null ? null : reads.page(path);
  const why = place === null || page === null ? null : leftOutReason(page, place.folder);
  return place === null || why === null ? null : { folder: place.folder, why };
}

/** The pages of one folder that are left out for one reason. */
export interface LeftOutPages {
  folder: LanguageFolder;
  why: LeftOutReason;
  pages: number;
  /** The first of them, in the order they were given. */
  examples: string[];
}

const EXAMPLES = 3;

/**
 * Which of the pages at `paths` are in a folder of `languages` and left out of its groups, by folder and reason: one
 * line for a person to act on, however many pages it is about.
 */
export function leftOutAmong(settings: LanguageSettings, reads: GroupReads, paths: Iterable<string>): LeftOutPages[] {
  const found = new Map<string, LeftOutPages>();
  for (const path of paths) {
    const mine = leftOutAt(settings, reads, path);
    if (mine === null) continue;
    const key = `${mine.folder.folder} ${mine.why}`;
    const known = found.get(key) ?? { folder: mine.folder, why: mine.why, pages: 0, examples: [] };
    known.pages += 1;
    if (known.examples.length < EXAMPLES) known.examples.push(path);
    found.set(key, known);
  }
  return [...found.values()];
}

/** The line that tells a person of the pages of one folder, with the `lang` that its pages need. */
function leftOutLine({ at }: LanguageSettings, { folder, why, pages, examples }: LeftOutPages): string {
  const { tag } = folder.audience;
  const ends = pages === 1 ? 'ends' : 'end';
  const where = at === 'end' ? `that ${ends} in ${folder.folder}` : `in ${folder.folder}`;
  const which = `${pages} ${pages === 1 ? 'page' : 'pages'} ${where} (${examples.join(', ')})`;
  if (why === 'no-lang') return `${which}: no \`lang\`; write \`lang: ${tag}\`.`;
  return `${which}: its \`lang\` does not fit \`lang: ${tag}\`.`;
}

/** How many folders a note names; the others are counted. */
const FOLDERS_NAMED = 5;

const ADVICE =
  'No page in another language links these pages. ' +
  'Write `lang` in the front matter, or in a path mapping rule of the source.';

/** The line for the folders that are not named: how many pages they have, and in how many folders. */
function restLine(rest: readonly LeftOutPages[]): string {
  const pages = rest.reduce((sum, found) => sum + found.pages, 0);
  const folders = new Set(rest.map(({ folder }) => folder.folder)).size;
  return `And ${pages} more ${pages === 1 ? 'page' : 'pages'} in ${folders} ${folders === 1 ? 'folder' : 'folders'}.`;
}

/**
 * What tells a person of the left-out pages: a line for each of the first folders, a count for the rest, and once
 * what to write. So the note of a site of 100 folders is as short as that of one with six. None without such pages.
 */
export function leftOutNotes(settings: LanguageSettings, found: readonly LeftOutPages[]): string[] {
  if (found.length === 0) return [];
  const named = found.slice(0, FOLDERS_NAMED).map((pages) => leftOutLine(settings, pages));
  const rest = found.slice(FOLDERS_NAMED);
  return [...named, ...(rest.length > 0 ? [restLine(rest)] : []), ADVICE];
}
