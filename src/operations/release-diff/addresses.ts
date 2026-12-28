// The public addresses that a publication takes away without taking away a page: of a page that becomes a header or a
// footer, and those that are no page: query indexes, the sitemap, /favicon.ico, and /index.plain.html, which answers
// 409 once a release has both `/` and `/index`. Files of the code and stored media stay public once they were live.
import { sitemapTargetOf } from '@foliwake/release-formats/query';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';

import { type ChannelRelease, pagesById } from '../preview-changes.js';
import type { CodeFacts } from './code-facts.js';
import type { Entries, Outcome, OutcomeName } from './outcomes.js';

export type AddressKind = 'index' | 'sitemap' | 'icon' | 'plain';

export interface AddressGone {
  path: string;
  kind: AddressKind;
  /** The results in which it goes. */
  when: OutcomeName[];
}

type Addresses = ReadonlyMap<string, AddressKind>;

const ICON_PATH = '/favicon.ico';
const PLAIN_INDEX_PATH = '/index.plain.html';

function besidesQueries({ hasIcon }: CodeFacts, entries: Entries): Array<[string, AddressKind]> {
  const answers = [Object.hasOwn(entries, '/'), Object.hasOwn(entries, '/index')].filter(Boolean).length;
  return [
    ...(hasIcon ? [[ICON_PATH, 'icon'] as [string, AddressKind]] : []),
    ...(answers === 1 ? [[PLAIN_INDEX_PATH, 'plain'] as [string, AddressKind]] : []),
  ];
}

/** Live's own, by the lists of its release. */
function addressesOfLive({ sr, cr }: ChannelRelease, code: CodeFacts): Addresses {
  const indexes = Object.keys(sr.indexes ?? {}).map((path): [string, AddressKind] => [path, 'index']);
  const sitemap = sitemapTargetOf(sr.sitemap);
  return new Map([
    ...indexes,
    ...(sitemap === null ? [] : [[sitemap, 'sitemap'] as [string, AddressKind]]),
    ...besidesQueries(code, cr.entries),
  ]);
}

/** Those of a result: a release builds its indexes from its code, and the sitemap only for a configured origin. */
function addressesOf({ code, entries }: Outcome, sitemapOrigin: string | null): Addresses {
  const indexes = (code.query?.indices ?? []).map(({ target }): [string, AddressKind] => [target, 'index']);
  const sitemap = sitemapOrigin === null ? null : (code.query?.sitemap ?? null);
  return new Map([
    ...indexes,
    ...(sitemap === null ? [] : [[sitemap.target, 'sitemap'] as [string, AddressKind]]),
    ...besidesQueries(code, entries),
  ]);
}

export interface AddressesFrom {
  live: ChannelRelease;
  code: CodeFacts;
  outcomes: readonly Outcome[];
  /** The site's `sitemap.origin`; null: no sitemap is built. */
  sitemapOrigin: string | null;
}

/** The addresses that live answers and are no pages, and that a result would not answer. */
export function addressesGone({ live, code, outcomes, sitemapOrigin }: AddressesFrom): AddressGone[] {
  const results = outcomes.map((outcome) => ({ name: outcome.name, has: addressesOf(outcome, sitemapOrigin) }));
  // `/` or `/index` gone as a page is told as that page; only the clash of the two is told here.
  const pages = new Map(outcomes.map(({ name, entries }) => [name, entries]));
  const isTold = (path: string, name: OutcomeName) =>
    path === PLAIN_INDEX_PATH && !Object.hasOwn(pages.get(name)!, '/') && !Object.hasOwn(pages.get(name)!, '/index');
  return [...addressesOfLive(live, code)]
    .map(([path, kind]) => {
      const gone = results.filter(({ name, has }) => !has.has(path) && !isTold(path, name));
      return { path, kind, when: gone.map(({ name }) => name) };
    })
    .filter(({ when }) => when.length > 0)
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** A page of live that has an address of its own on one side only; a header or footer page has none. */
export interface RoleChange {
  code: 'PAGE_BECOMES_PART' | 'PART_BECOMES_PAGE';
  when: OutcomeName[];
}

/** By page ID. A page that a result does not have has no role there. */
export function roleChanges(live: ChannelRelease, code: CodeFacts, outcomes: readonly Outcome[]) {
  const parts = fragmentPaths(code.chrome, live.cr.entries);
  const results = outcomes.map(({ name, entries, code: { chrome } }) => {
    const paths = new Map(Object.entries(entries).map(([path, entry]) => [entry.page_id, path]));
    return { name, paths, parts: fragmentPaths(chrome, entries) };
  });
  const changes = new Map<string, RoleChange>();
  for (const [id, { path }] of pagesById(live)) {
    const wasPart = parts.has(path);
    const isOther = ({ paths, parts: now }: (typeof results)[number]) =>
      paths.has(id) && now.has(paths.get(id)!) !== wasPart;
    const when = results.filter(isOther).map(({ name }) => name);
    if (when.length > 0) changes.set(id, { code: wasPart ? 'PART_BECOMES_PAGE' : 'PAGE_BECOMES_PART', when });
  }
  return changes;
}

export type RoleChanges = ReturnType<typeof roleChanges>;

/** The results whose code has other access rules than live's: addresses may close or open with them. */
export const otherAccessRules = (code: CodeFacts, outcomes: readonly Outcome[]): OutcomeName[] =>
  outcomes.filter((outcome) => outcome.code.access !== code.access).map(({ name }) => name);
