// The public addresses that a publication takes away without taking away a page: of a page that becomes a header or a
// footer, and those that are no page: query indexes, the sitemap, /favicon.ico, and /index.plain.html, which answers
// 409 once a release has both `/` and `/index`. An address goes when a result has it no more, and also when it closes:
// what it holds may close it under the same access rules. The origin's own function decides that. Files of the code
// and stored media stay public once they were live.
import { routeIsOpen } from '@foliwake/origin/route-access';
import { indexFilter } from '@foliwake/release-formats/query';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import type { SitemapSetting } from '@foliwake/release-formats/sitemap-setting';

import { pagesById as pagesOfContent } from '../../publish/records.js';
import { planSitemap } from '../../publish/sitemap-build.js';
import type { Digest } from '../../shared/canonical.js';
import { type ChannelRelease, pagesById } from '../preview-changes.js';
import type { CodeFacts } from './code-facts.js';
import type { Entries, Outcome, OutcomeName } from './outcomes.js';

export type AddressKind = 'index' | 'sitemap' | 'icon' | 'plain';

export interface AddressGone {
  path: string;
  kind: AddressKind;
  /** `removed`: a result does not answer it; `closed`: it answers only with a token, where anyone could read it. */
  how: 'removed' | 'closed';
  /** The results in which it goes so. */
  when: OutcomeName[];
}

/** A release or a result: the addresses it answers, the pages it has and the code that decides about them. */
interface Answering {
  addresses: ReadonlyMap<string, AddressKind>;
  entries: Entries;
  code: CodeFacts;
}

const ICON_PATH = '/favicon.ico';
const PLAIN_INDEX_PATH = '/index.plain.html';

const hasPage = (entries: Entries, path: string): boolean => Object.hasOwn(entries, path);

function besidesQueries({ hasIcon }: CodeFacts, entries: Entries): Array<[string, AddressKind]> {
  const answers = ['/', '/index'].filter((path) => hasPage(entries, path)).length;
  return [
    ...(hasIcon ? [[ICON_PATH, 'icon'] as [string, AddressKind]] : []),
    ...(answers === 1 ? [[PLAIN_INDEX_PATH, 'plain'] as [string, AddressKind]] : []),
  ];
}

/** What a sitemap depends on besides the release: the live origin, and what the delivery does without rules. */
export interface SitemapFacts {
  /** The `sitemap` line of each code; it matters only when live has a sitemap, and is absent otherwise. */
  settings: ReadonlyMap<CodeFacts, SitemapSetting | null>;
  origin: string | null;
  closedWithoutRules: boolean;
}

/** Where a result has its sitemap; null: it has none. */
function sitemapOfResult(
  { code, entries }: Outcome,
  { settings, origin, closedWithoutRules }: SitemapFacts,
): string | null {
  const { chrome, access: rules } = code;
  const setting = settings.get(code) ?? null;
  if (setting === null) return null;
  const access = rules === null ? ({ state: 'none' } as const) : ({ state: 'rules', config: rules.config } as const);
  const accessDigest = (rules?.digest ?? null) as Digest | null;
  const side = { setting, entries, chrome, access, accessDigest, closedWithoutRules };
  return planSitemap(side, origin).build ? setting.target : null;
}

/** Where live has a sitemap that its delivery shows; null: it has none. */
export function sitemapOfLive({ sitemap_files: files }: ChannelRelease['sr'], origin: string | null): string | null {
  return files?.manifest !== undefined && files.origin === origin ? files.target : null;
}

/** Live, with the indexes and the sitemap that its release lists. */
function answeringLive({ sr, cr: { entries } }: ChannelRelease, code: CodeFacts, facts: SitemapFacts): Answering {
  const indexes = Object.keys(sr.indexes ?? {}).map((path): [string, AddressKind] => [path, 'index']);
  const sitemap = sitemapOfLive(sr, facts.origin);
  const addresses = new Map([
    ...indexes,
    ...(sitemap === null ? [] : [[sitemap, 'sitemap'] as [string, AddressKind]]),
    ...besidesQueries(code, entries),
  ]);
  return { addresses, entries, code };
}

/** A result: a release builds its indexes and its sitemap from its code and its pages. */
function answeringResult(outcome: Outcome, facts: SitemapFacts): Answering {
  const { code, entries } = outcome;
  const indexes = (code.query?.indices ?? []).map(({ target }): [string, AddressKind] => [target, 'index']);
  const sitemap = sitemapOfResult(outcome, facts);
  const addresses = new Map([
    ...indexes,
    ...(sitemap === null ? [] : [[sitemap, 'sitemap'] as [string, AddressKind]]),
    ...besidesQueries(code, entries),
  ]);
  return { addresses, entries, code };
}

/** The pages an index lists, as the publisher builds it (src/publish/indexes.ts): never a header or footer. */
export function pagesInIndex({ entries, code }: Pick<Answering, 'entries' | 'code'>, target: string): string[] | null {
  const index = code.query?.indices.find((each) => each.target === target);
  if (index === undefined) return null;
  const parts = fragmentPaths(code.chrome, entries);
  const isIncluded = indexFilter(index);
  return Object.keys(entries).filter((path) => isIncluded(path) && !parts.has(path));
}

/** Whether anyone may read the address, where the origin applies access rules. */
function isOpen({ addresses, entries, code }: Answering, path: string): Promise<boolean> {
  return routeIsOpen(path, {
    config: code.access?.config ?? null,
    index: addresses.get(path) === 'index' ? { digest: path } : null,
    entries: async () => entries,
    indexRows: async (target) => pagesInIndex({ entries, code }, target)?.map((page) => [page]) ?? null,
  });
}

async function wayGone(path: string, live: Answering, result: Answering): Promise<AddressGone['how'] | null> {
  if (result.addresses.has(path)) return (await isOpen(live, path)) && !(await isOpen(result, path)) ? 'closed' : null;
  // `/` or `/index` gone as a page is told as that page; only the clash of the two is told here.
  const isPageGone = path === PLAIN_INDEX_PATH && !['/', '/index'].some((page) => hasPage(result.entries, page));
  return isPageGone ? null : 'removed';
}

export interface AddressesFrom {
  live: ChannelRelease;
  code: CodeFacts;
  outcomes: readonly Outcome[];
  sitemap: SitemapFacts;
}

/**
 * The addresses that are no pages, that live answers and a result would not (`removed`), or that anyone may read on live
 * and nobody without a token in a result (`closed`).
 */
export async function addressesGone({ live, code, outcomes, sitemap }: AddressesFrom): Promise<AddressGone[]> {
  const now = answeringLive(live, code, sitemap);
  const results = outcomes.map((outcome) => ({ name: outcome.name, result: answeringResult(outcome, sitemap) }));
  const gone: AddressGone[] = [];
  for (const [path, kind] of [...now.addresses].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const when: Record<AddressGone['how'], OutcomeName[]> = { removed: [], closed: [] };
    for (const { name, result } of results) {
      const how = await wayGone(path, now, result);
      if (how !== null) when[how].push(name);
    }
    for (const how of ['removed', 'closed'] as const)
      if (when[how].length > 0) gone.push({ path, kind, how, when: when[how] });
  }
  return gone;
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
    return { name, pages: pagesOfContent({ entries }), parts: fragmentPaths(chrome, entries) };
  });
  const changes = new Map<string, RoleChange>();
  for (const [id, { path }] of pagesById(live)) {
    const wasPart = parts.has(path);
    const isOther = ({ pages, parts: now }: (typeof results)[number]) => {
      const page = pages.get(id);
      return page !== undefined && now.has(page.path) !== wasPart;
    };
    const when = results.filter(isOther).map(({ name }) => name);
    if (when.length > 0) changes.set(id, { code: wasPart ? 'PART_BECOMES_PAGE' : 'PAGE_BECOMES_PART', when });
  }
  return changes;
}

export type RoleChanges = ReturnType<typeof roleChanges>;

/** The results whose code has other access rules than live's: addresses may close or open with them. */
export const otherAccessRules = (code: CodeFacts, outcomes: readonly Outcome[]): OutcomeName[] =>
  outcomes.filter((outcome) => outcome.code.access?.digest !== code.access?.digest).map(({ name }) => name);
