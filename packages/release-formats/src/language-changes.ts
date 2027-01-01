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

/** The left-out pages of one folder or ending for one reason, in plain fields: what a result says of them. */
export interface LeftOutGroup {
  /** Where the languages of the site are: in a folder, or at the end of an address. */
  where: 'folder' | 'ending';
  /** That folder or ending, such as `/de`. */
  place: string;
  /** The tag of the place in site.yaml: the `lang` that fits its pages. */
  tag: string;
  reason: LeftOutReason;
  pages: number;
  /** The first of them. */
  paths: string[];
}

/** What a result says of the pages that `languages` leaves out of their groups. */
export interface LeftOutReport {
  /** All of them. */
  pages: number;
  /** By place and reason, the first of them. */
  groups: LeftOutGroup[];
  /** How many more such groups there are. */
  omitted: number;
}

/** How many groups a result lists; the others are counted. */
const GROUPS_LISTED = 20;

/** The report of what `leftOutAmong` found; null: no page is left out. */
export function leftOutReport({ at }: LanguageSettings, found: readonly LeftOutPages[]): LeftOutReport | null {
  if (found.length === 0) return null;
  const groupOf = ({ folder, why, pages, examples }: LeftOutPages): LeftOutGroup => ({
    where: at === 'end' ? 'ending' : 'folder',
    place: folder.folder,
    tag: folder.audience.tag,
    reason: why,
    pages,
    paths: examples,
  });
  return {
    pages: found.reduce((sum, each) => sum + each.pages, 0),
    groups: found.slice(0, GROUPS_LISTED).map(groupOf),
    omitted: Math.max(0, found.length - GROUPS_LISTED),
  };
}

/** The line that tells a person of one group, with the `lang` that its pages need. */
function leftOutLine({ where, place, tag, reason, pages, paths }: LeftOutGroup): string {
  const ends = pages === 1 ? 'ends' : 'end';
  const at = where === 'ending' ? `that ${ends} in ${place}` : `in ${place}`;
  const which = `${pages} ${pages === 1 ? 'page' : 'pages'} ${at} (${paths.join(', ')})`;
  if (reason === 'no-lang') return `${which}: no \`lang\`; write \`lang: ${tag}\`.`;
  return `${which}: its \`lang\` does not fit \`lang: ${tag}\`.`;
}

/** How many groups a client that shows lines names; the others are counted. */
const GROUPS_NAMED = 5;

const ADVICE =
  'No page in another language links these pages. ' +
  'Write `lang` in the front matter, or in a path mapping rule of the source.';

/**
 * The report as lines, for a client that shows text: one for each of the first groups, the number of pages in the
 * others, and once what to write.
 */
export function leftOutLines({ pages, groups }: LeftOutReport): string[] {
  const named = groups.slice(0, GROUPS_NAMED);
  const rest = pages - named.reduce((sum, group) => sum + group.pages, 0);
  const more = rest > 0 ? [`And ${rest} more ${rest === 1 ? 'page' : 'pages'} elsewhere.`] : [];
  return [...named.map(leftOutLine), ...more, ADVICE];
}
