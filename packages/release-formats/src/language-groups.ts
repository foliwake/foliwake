// Which pages of a site are one page in several languages, by the `languages` lines of site.yaml
// (language-settings.ts).
//
// By address: the longest folder that a path is in takes it, and what is left of the path names the group. With
// `folders: { /: en, /de: de }`, the pages /prices and /de/prices are one group, and so are / and /de. A site whose
// addresses end with the language (`endings`) is read the same way from the other end. Nothing is
// stored: a group is worked out from the release that answers, with one lookup for each folder and never a walk
// through its pages. So every member works out the same group, and the links between them are mutual by construction.
//
// A member is a page of its own that a stranger can open, and whose own `lang` fits the tag of its folder. The engine
// writes no `lang` for a page: a page without one, or with another language, is left out and reported.
import { type AdvertisedRelease, isNoindex, isOpenToAnybody } from './advertised.js';
import { PATH_MAX_LENGTH } from './constants.js';
import type { LanguageFolder, LanguageSettings } from './language-settings.js';
import { speaksFor } from './language-tags.js';

/** What a group needs to know of a page. */
export interface GroupPage {
  /** The `lang` its author wrote; null: none. */
  lang: string | null;
  /** Whether it asks search engines to stay away (`robots: noindex`). Readers still open it. */
  noindex: boolean;
}

/** How a group reads a release: one page at a time. */
export interface GroupReads {
  /** The page at `path`; null when there is none that is a page of its own and open to a stranger now. */
  page(path: string): GroupPage | null;
}

export interface GroupMember {
  /** Whom the page is for: the tag of its folder. */
  tag: string;
  path: string;
  noindex: boolean;
}

export type LeftOutReason = 'no-lang' | 'other-lang';

/** A page that is where a member would be, and is none. */
export interface LeftOut {
  path: string;
  folder: LanguageFolder;
  why: LeftOutReason;
}

export interface LanguageGroup {
  /** In the order of their tags. */
  members: GroupMember[];
  leftOut: LeftOut[];
}

const NO_GROUP: LanguageGroup = Object.freeze({ members: [], leftOut: [] });

const byLength = new WeakMap<LanguageSettings, LanguageFolder[]>();
const byTag = new WeakMap<LanguageSettings, LanguageFolder[]>();

function longestFirst(settings: LanguageSettings): LanguageFolder[] {
  const known = byLength.get(settings);
  if (known) return known;
  const sorted = [...settings.folders].sort((a, b) => b.folder.length - a.folder.length);
  byLength.set(settings, sorted);
  return sorted;
}

function inTagOrder(settings: LanguageSettings): LanguageFolder[] {
  const known = byTag.get(settings);
  if (known) return known;
  const sorted = [...settings.folders].sort((a, b) => (a.audience.tag < b.audience.tag ? -1 : 1));
  byTag.set(settings, sorted);
  return sorted;
}

/** Whether the path is in the folder, or has the ending: by whole segments, as both begin with a slash. */
function hasPlace({ at }: LanguageSettings, path: string, folder: string): boolean {
  if (folder === '/') return true;
  return at === 'end' ? path.endsWith(folder) : path === folder || path.startsWith(`${folder}/`);
}

/** The path without its folder or ending. */
function withoutPlace({ at }: LanguageSettings, path: string, folder: string): string {
  if (folder === '/') return path;
  return at === 'end' ? path.slice(0, -folder.length) : path.slice(folder.length);
}

/** Where a path is: its folder or ending, and the rest of it, which names its group; `/` when nothing is left. */
export interface Place {
  folder: LanguageFolder;
  rest: string;
}

/** The place of `path`: the longest folder or ending that it has, by whole segments. Null: it has none. */
export function placeOf(settings: LanguageSettings, path: string): Place | null {
  const folder = longestFirst(settings).find((candidate) => hasPlace(settings, path, candidate.folder));
  if (folder === undefined) return null;
  return { folder, rest: withoutPlace(settings, path, folder.folder) || '/' };
}

/** The address that the group `rest` has in `folder`, or with it as its ending. */
function addressIn({ at }: LanguageSettings, { folder }: LanguageFolder, rest: string): string {
  if (rest === '/') return folder;
  if (folder === '/') return rest;
  return at === 'end' ? `${rest}${folder}` : `${folder}${rest}`;
}

/**
 * The address of the group in `folder`, when a page there would belong to this folder and this group. `/de/prices`
 * is no address of the folder `/` when `/de` is a folder too: it is the page `/prices` of that one.
 */
function ownAddress(settings: LanguageSettings, folder: LanguageFolder, rest: string): string | null {
  const address = addressIn(settings, folder, rest);
  if (address.length > PATH_MAX_LENGTH) return null;
  const place = placeOf(settings, address);
  return place !== null && place.folder === folder && place.rest === rest ? address : null;
}

/** Why a page at its own address in `folder` is no member; null: it is one. */
export function leftOutReason(page: GroupPage, folder: LanguageFolder): LeftOutReason | null {
  if (page.lang === null) return 'no-lang';
  return speaksFor(page.lang, folder.audience) ? null : 'other-lang';
}

/** The group that `rest` names, as `reads` has its pages. */
export function groupAt(settings: LanguageSettings, rest: string, reads: GroupReads): LanguageGroup {
  const group: LanguageGroup = { members: [], leftOut: [] };
  for (const folder of inTagOrder(settings)) {
    const path = ownAddress(settings, folder, rest);
    const page = path === null ? null : reads.page(path);
    if (path === null || page === null) continue;
    const why = leftOutReason(page, folder);
    if (why === null) group.members.push({ tag: folder.audience.tag, path, noindex: page.noindex });
    else group.leftOut.push({ path, folder, why });
  }
  return group;
}

/** The group of the page at `path`; one without members when the path is in no folder. */
export function groupOf(settings: LanguageSettings, path: string, reads: GroupReads): LanguageGroup {
  const place = placeOf(settings, path);
  return place === null ? NO_GROUP : groupAt(settings, place.rest, reads);
}

/** One `hreflang` link: a tag, or `x-default`, and the page it names. */
export interface LanguageLink {
  hreflang: string;
  path: string;
}

/**
 * The `hreflang` links of the page at `path`: every member that search engines may index, itself too, in the order of
 * the tags, then `x-default` when the folder of `languages.default` has such a member. None unless this page is one of
 * at least two: a link to a page that does not link back is ignored.
 */
export function headLinks(settings: LanguageSettings, group: LanguageGroup, path: string): LanguageLink[] {
  const indexed = group.members.filter((member) => !member.noindex);
  if (indexed.length < 2 || !indexed.some((member) => member.path === path)) return [];
  const links = indexed.map((member) => ({ hreflang: member.tag, path: member.path }));
  const fallback = indexed.find((member) => member.tag === settings.default);
  return fallback ? [...links, { hreflang: 'x-default', path: fallback.path }] : links;
}

/** What the site's own code is told of a page's counterparts, for a language switcher. */
export interface CounterpartFact {
  lang: string;
  path: string;
}

/**
 * The counterparts of the page at `path` for its readers: every member, itself too, also one that search engines are
 * asked to stay away from. None unless this page is one of at least two.
 */
export function readerFacts(group: LanguageGroup, path: string): CounterpartFact[] {
  const { members } = group;
  if (members.length < 2 || !members.some((member) => member.path === path)) return [];
  return members.map((member) => ({ lang: member.tag, path: member.path }));
}

type ReleaseEntries = Readonly<Record<string, { metadata?: { lang?: unknown; fields?: Record<string, unknown> } }>>;

/** What a group needs to know of an entry. */
function groupPageOf(entry: ReleaseEntries[string]): GroupPage {
  const { lang, fields } = entry.metadata ?? {};
  const authored = typeof lang === 'string' && lang !== '' ? lang : null;
  return { lang: authored, noindex: isNoindex(fields as Parameters<typeof isNoindex>[0]) };
}

/** The pages of `entries` that `isShown` lets a group see. */
function readsOf(entries: ReleaseEntries, isShown: (path: string) => boolean): GroupReads {
  return { page: (path) => (Object.hasOwn(entries, path) && isShown(path) ? groupPageOf(entries[path]!) : null) };
}

/**
 * The pages of a release as a group reads them: its own pages that anybody may read by its rules, no header or footer.
 * `isDenied`: what the delivery closes on top of the release (an emergency restriction). No token is asked: it never
 * makes a group larger.
 */
export function releaseGroupReads(
  entries: ReleaseEntries,
  release: AdvertisedRelease,
  isDenied: (path: string) => boolean = () => false,
): GroupReads {
  return readsOf(
    entries,
    (path) => !release.fragments.has(path) && isOpenToAnybody(path, release) && !isDenied(path),
  );
}

/**
 * The pages of a preview, or of a working folder, as a group reads them: every page that is no header or footer.
 * Whoever sees a preview may see all of it, so no rule of the live site closes a page here.
 */
export function previewGroupReads(entries: ReleaseEntries, fragments: ReadonlySet<string>): GroupReads {
  return readsOf(entries, (path) => !fragments.has(path));
}
