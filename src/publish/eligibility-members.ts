// What one site release adds to its channel's eligibility sets (eligibility index design §6.1): the media
// file names its content release lists and, on live, its code release; on preview, its code release only
// when it is a migration preview. The same rule the origin's walk learns by (origin/eligibility.ts
// `learnCommittedRelease`). Pure.
import { type Channel, type EligibilityAdditions, type SetName } from '@foliwake/release-formats/eligibility';

import type { ContentReleaseRecord, SiteReleaseRecord } from './records.js';

/** A media key the origin's media route can ask for, by the set it belongs to and its file name. */
const SHARED_MEDIA = /^media\/([0-9a-f]{64}\.[a-z0-9]+)$/;
const PREVIEW_MEDIA = /^preview\/media\/([0-9a-f]{64}\.[a-z0-9]+)$/;

/** The members of one release, per set: plain arrays (a merge may read them twice). */
export type ReleaseMembers = Record<SetName, string[]>;

/** The fields of a site release that decide its code member. */
export type CodeFacts = Pick<SiteReleaseRecord, 'code_release' | 'preview_update'>;

export function emptyMembers(channel: Channel): ReleaseMembers {
  const members: Partial<ReleaseMembers> = { code: [], media: [] };
  if (channel === 'preview') members['preview/media'] = [];
  return members as ReleaseMembers;
}

/**
 * The set of a listed media key and its member, or null. Live lists shared `media/<file>` keys only; a preview
 * also lists `preview/media/<file>` (previews older than the no-copy amendment). A key of another shape is no
 * key the origin can ask for (`MEDIA_FILE_NAME`), so it is no member.
 */
export function mediaMemberOf(channel: Channel, key: string): { set: SetName; member: string } | null {
  const shared = SHARED_MEDIA.exec(key);
  if (shared) return { set: 'media', member: shared[1]! };
  const legacy = channel === 'preview' ? PREVIEW_MEDIA.exec(key) : null;
  return legacy ? { set: 'preview/media', member: legacy[1]! } : null;
}

/** The code member of a release: its code release on live; on preview only for `preview_update: 'migration'`. */
export function codeMemberOf(channel: Channel, release: CodeFacts): string | null {
  if (channel === 'live') return release.code_release;
  return release.preview_update === 'migration' ? release.code_release : null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The media keys of a content release's entries, or null when they are not the shape a content release has:
 * an object of entries, each with an array of strings. Records are trusted by type only, so a damaged one is
 * refused here rather than read as fewer (or other) keys.
 */
export function mediaKeysOf(entries: unknown): string[] | null {
  if (!isPlainObject(entries)) return null;
  const keys: string[] = [];
  for (const entry of Object.values(entries)) {
    const media = isPlainObject(entry) ? entry.media : undefined;
    if (!Array.isArray(media)) return null;
    for (const key of media) {
      if (typeof key !== 'string') return null;
      keys.push(key);
    }
  }
  return keys;
}

/** Adds the media members of a content release's entries to `into`; false when the entries are malformed. */
export function addMediaOf(channel: Channel, entries: unknown, into: ReleaseMembers): boolean {
  const keys = mediaKeysOf(entries);
  if (keys === null) return false;
  for (const key of keys) {
    const found = mediaMemberOf(channel, key);
    if (found) into[found.set].push(found.member);
  }
  return true;
}

/**
 * Every member one release adds to its channel's sets (duplicates are allowed; the format removes them), or
 * null when its entries are malformed.
 */
export function releaseMembers(
  channel: Channel,
  release: CodeFacts,
  entries: ContentReleaseRecord['entries'],
): ReleaseMembers | null {
  const members = emptyMembers(channel);
  if (!addMediaOf(channel, entries, members)) return null;
  const code = codeMemberOf(channel, release);
  if (code !== null) members.code.push(code);
  return members;
}

/** `members` without what `known` holds, set by set: the candidates a base may lack (§6.3 step 4). */
export function withoutKnown(members: ReleaseMembers, known: ReleaseMembers): ReleaseMembers {
  const result = {} as ReleaseMembers;
  for (const [set, list] of Object.entries(members) as [SetName, string[]][]) {
    const held = new Set(known[set] ?? []);
    result[set] = list.filter((member) => !held.has(member));
  }
  return result;
}

/** Adds every member of `more` to `into` (one by one: a set can hold more members than a call has arguments). */
export function addMembers(into: ReleaseMembers, more: ReleaseMembers): void {
  for (const [set, list] of Object.entries(more) as [SetName, string[]][]) {
    const target = into[set];
    for (const member of list) target.push(member);
  }
}

/** The members as the format's additions (arrays). */
export const asAdditions = (members: ReleaseMembers): EligibilityAdditions => ({ ...members });
