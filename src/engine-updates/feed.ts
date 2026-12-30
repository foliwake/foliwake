// The list of engine releases (docs/contracts/engine-releases.md): the file `releases.json` of the newest release on
// GitHub. It comes from outside, so all of it is checked, and a wrong one is not used at all.
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { commitForm, positionForm } from '../shared/engine-version.js';

const PART = '(?:0|[1-9]\\d{0,5})';
const NUMBER = new RegExp(`^${PART}\\.${PART}\\.${PART}$`);

export const RELEASES = 'https://github.com/foliwake/foliwake/releases';

/** The only address of a release's notes: the dashboard links to nothing else. */
const notesOf = (number: string): string => `${RELEASES}/tag/v${number}`;

const releaseForm = z
  .object({
    number: z.string().regex(NUMBER),
    date: z.iso.date(),
    position: positionForm,
    commit: commitForm,
    security: z.boolean(),
    breaking: z.boolean(),
    notes: z.string(),
  })
  .refine(({ number, notes }) => notes === notesOf(number));

export type EngineRelease = z.infer<typeof releaseForm>;

function isHigher(number: string, than: string): boolean {
  const [a, b] = [number, than].map((text) => text.split('.').map(Number));
  const differs = a.findIndex((part, index) => part !== b[index]);
  return differs !== -1 && a[differs] > b[differs];
}

/** Newest first: each release is higher and later than the next one, so none is there twice. */
const isOrdered = ({ releases }: { releases: EngineRelease[] }): boolean =>
  releases.slice(1).every((older, index) => {
    const newer = releases[index];
    return newer.position > older.position && isHigher(newer.number, older.number);
  });

const isSame = (a: EngineRelease, b: EngineRelease | null): boolean => isDeepStrictEqual(a, b);

/** `latestSecurity` is the newest one of the list; one that is not listed is lower and older than the whole list. */
function isSecurityRight({ releases, latestSecurity, complete }: Omit<ReleaseFeed, 'version'>): boolean {
  const listed = releases.find(({ security }) => security);
  if (listed) return isSame(listed, latestSecurity);
  if (latestSecurity === null) return true;
  const oldest = releases[releases.length - 1];
  const isOlder = latestSecurity.position < oldest.position && isHigher(oldest.number, latestSecurity.number);
  return !complete && latestSecurity.security && isOlder;
}

const feedForm = z
  .object({
    version: z.literal(1),
    releases: z.array(releaseForm).min(1),
    latestSecurity: releaseForm.nullable(),
    complete: z.boolean(),
  })
  .refine(isOrdered)
  .refine(isSecurityRight);

export interface ReleaseFeed {
  version: 1;
  /** The newest releases, the newest first. */
  releases: EngineRelease[];
  /** The newest release with a security fix of all there ever were, also when the list no longer has it. */
  latestSecurity: EngineRelease | null;
  /** Whether the list has every release there is. */
  complete: boolean;
}

/** More than the size of the file can hold; the entries are counted before each is looked at. */
const MAX_RELEASES = 300;

function isSmallEnough(value: unknown): boolean {
  const { releases } = (value ?? {}) as { releases?: unknown };
  return Array.isArray(releases) && releases.length <= MAX_RELEASES;
}

/** The feed in `text`; null when anything in it is wrong. */
export function parseFeed(text: string): ReleaseFeed | null {
  try {
    const value: unknown = JSON.parse(text);
    return isSmallEnough(value) ? feedForm.parse(value) : null;
  } catch {
    return null;
  }
}

/** Every release that the feed names, the newest first. */
export function allReleases({ releases, latestSecurity }: ReleaseFeed): EngineRelease[] {
  const isListed = latestSecurity === null || releases.some(({ number }) => number === latestSecurity.number);
  return isListed ? releases : [...releases, latestSecurity];
}

const oldestOf = ({ releases }: ReleaseFeed): number => releases[releases.length - 1].position;

/** Whether the feed would list a release at `position`, if there is one. */
const covers = (feed: ReleaseFeed, position: number): boolean => feed.complete || position >= oldestOf(feed);

/** The same release, and nothing that made it worth a warning has been taken back. */
function isKept(known: EngineRelease, next: EngineRelease | undefined): boolean {
  if (next === undefined) return false;
  const isSameBuild = next.number === known.number && next.commit === known.commit;
  return isSameBuild && (next.security || !known.security) && (next.breaking || !known.breaking);
}

/**
 * Whether `next` cannot follow `known`: a release is never taken back or changed, and a new one is the newest. A list
 * may leave out old releases, and name something as security or breaking that it did not name so before.
 */
export function contradicts(next: ReleaseFeed, known: ReleaseFeed): boolean {
  const [before, after] = [known, next].map((feed) => new Map(allReleases(feed).map((each) => [each.position, each])));
  const isLost = [...before.values()].some(
    (each) => covers(next, each.position) && !isKept(each, after.get(each.position)),
  );
  const newest = known.releases[0].position;
  const isInserted = [...after.keys()].some((at) => at <= newest && covers(known, at) && !before.has(at));
  const isSecurityLost = (next.latestSecurity?.position ?? 0) < (known.latestSecurity?.position ?? 0);
  return isLost || isInserted || isSecurityLost || next.releases[0].position < newest;
}
