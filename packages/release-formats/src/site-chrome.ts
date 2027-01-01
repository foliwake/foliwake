// Site chrome: the header and footer every page of a site shares, written by authors as ordinary content
// pages (site.yaml `chrome`, a page's `header` / `footer` field). The origin composes the body of the
// fragment page of the SAME release around the page's <main> per request, so one edit to the fragment
// changes every page without republishing them. Shared by the origin, the history view, integration
// review and the local dev shell, so all of them choose the same fragments and write the same landmarks.
//
//   chrome:
//     header: /nav       # the page whose body is every page's <header>
//     footer: /footer    # the page whose body is every page's <footer>
//
// A page used as a fragment (named here or by a page's override) is not a page of its own: preview and
// live answer 404 for its URL and indexes and sitemaps leave it out. Its `.plain.html` stays served.
import { PATH_MAX_LENGTH, PATH_PATTERN } from './constants.js';
import { imagePriorityRanges } from './media-urls.js';

/** The landmarks a site's chrome can fill, in document order around <main>. */
export const CHROME_SLOTS = ['header', 'footer'] as const;
export type ChromeSlot = (typeof CHROME_SLOTS)[number];

/** site.yaml `chrome` and the shell's `chrome`: the fragment page path of each slot the site fills. */
export type SiteChrome = Partial<Record<ChromeSlot, string>>;

/** The fragment HTML of one page, by slot: a slot without a fragment has no landmark. */
export type ChromeHtml = Partial<Record<ChromeSlot, string>>;

type PageFields = Readonly<Record<string, unknown>> | undefined;
type Entries = Readonly<Record<string, { metadata?: { fields?: PageFields } }>>;

/** Why `value` cannot name a fragment page (null: it can): a normalized page path other than `/`. */
export function chromePathProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'must be a page path such as /nav';
  if (value === '/') return 'cannot be the root page /';
  const isPagePath = value.length <= PATH_MAX_LENGTH && PATH_PATTERN.test(value);
  return isPagePath ? null : 'is not a page path (lowercase segments such as /nav or /site/footer)';
}

function overrideOf(fields: PageFields, slot: ChromeSlot): string | null {
  const value = fields !== undefined && Object.hasOwn(fields, slot) ? fields[slot] : undefined;
  return chromePathProblem(value) === null ? (value as string) : null;
}

/**
 * The fragment path of each slot for one page: its own `header` / `footer` page field when that is a
 * page path, else the site's. Nothing without site chrome: the fields are ordinary page fields then.
 */
export function pageChromePaths(chrome: SiteChrome | null | undefined, fields: PageFields): SiteChrome {
  if (!chrome) return {};
  const paths: SiteChrome = {};
  for (const slot of CHROME_SLOTS) {
    const path = overrideOf(fields, slot) ?? chrome[slot];
    if (path !== undefined) paths[slot] = path;
  }
  return paths;
}

const fragmentSets = new WeakMap<Entries, Map<string, ReadonlySet<string>>>();

function collectFragmentPaths(chrome: SiteChrome, entries: Entries): ReadonlySet<string> {
  const paths = new Set<string>(CHROME_SLOTS.flatMap((slot) => chrome[slot] ?? []));
  for (const entry of Object.values(entries)) {
    for (const slot of CHROME_SLOTS) {
      const override = overrideOf(entry.metadata?.fields, slot);
      if (override !== null) paths.add(override);
    }
  }
  return paths;
}

/**
 * Every page path of a release used as a fragment: the site's slots and every page override. Kept per
 * entries object (releases are immutable), so a request does not walk the release again.
 */
export function fragmentPaths(chrome: SiteChrome | null | undefined, entries: Entries): ReadonlySet<string> {
  if (!chrome) return new Set();
  const key = JSON.stringify(chrome);
  let known = fragmentSets.get(entries);
  if (!known) {
    known = new Map();
    fragmentSets.set(entries, known);
  }
  const found = known.get(key) ?? collectFragmentPaths(chrome, entries);
  known.set(key, found);
  return found;
}

/** Whether the page at `path` is a fragment, so not a page of its own. */
export function isFragmentPage(chrome: SiteChrome | null | undefined, entries: Entries, path: string): boolean {
  return fragmentPaths(chrome, entries).has(path);
}

/**
 * The fragment HTML of one page: for each slot, `read` of the page `find` gives at its fragment path.
 * A slot whose page the release does not have (or `find` refuses) has none.
 */
export async function readPageChrome<T>(
  paths: SiteChrome,
  find: (path: string) => T | null,
  read: (page: T, slot: ChromeSlot, path: string) => Promise<string> | string,
): Promise<ChromeHtml> {
  const html: ChromeHtml = {};
  for (const slot of CHROME_SLOTS) {
    const path = paths[slot];
    const page = path === undefined ? null : find(path);
    if (page !== null) html[slot] = await read(page, slot, path as string);
  }
  return html;
}

// A fragment was prepared as a page in its own right. Only the content keeps its picture priority.
function landmark(slot: ChromeSlot, body: string | undefined, indent: string): string {
  if (body === undefined) return '';
  let html = `${indent}<${slot}>\n`;
  let from = 0;
  for (const [start, end] of imagePriorityRanges(body)) {
    html += body.slice(from, start);
    from = end;
  }
  return `${html}${body.slice(from)}\n${indent}</${slot}>\n`;
}

/** The <header> landmark before <main>; '' without one. */
export function chromeBeforeMain(html: ChromeHtml | null | undefined, indent = ''): string {
  return landmark('header', html?.header, indent);
}

/** The <footer> landmark after </main>; '' without one. */
export function chromeAfterMain(html: ChromeHtml | null | undefined, indent = ''): string {
  return landmark('footer', html?.footer, indent);
}
