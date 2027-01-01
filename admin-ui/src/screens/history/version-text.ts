// The words of one version on the History thread: its time (today, yesterday, a date), what it did and what
// it touched, and whether a later version made it live again. The zone is said once, in the screen's
// header. Pure (no React): test/admin-ui/history-format.test.js runs it in node.
import type { HistoryEntry } from '../../api/types';
import { ZONE } from './format';

type Entry = Pick<HistoryEntry, 'event' | 'pages' | 'rollbackTo' | 'generation' | 'release' | 'current' | 'isEmpty'>;

const DAY_MS = 86_400_000;

const two = (n: number) => String(n).padStart(2, '0');
const clock = (date: Date) => `${two(date.getHours())}:${two(date.getMinutes())}`;
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** «today», «yesterday», «3 Dec», «3 Dec 2025»: the day of `iso` seen from `now`, in the browser's zone. */
export function dayLabel(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  const month = new Intl.DateTimeFormat('en-GB', { month: 'short' }).format(date);
  const year = date.getFullYear() === now.getFullYear() ? '' : ` ${date.getFullYear()}`;
  return `${date.getDate()} ${month}${year}`;
}

/** «today 09:52», «3 Dec 16:40»: a version's time on the thread. */
export function dayTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${dayLabel(iso, now)} ${clock(date)}`;
}

/** «09:52»: a time inside a day group (Activity). */
export function timeOf(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : clock(date);
}

function offsetOf(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const sign = minutes >= 0 ? '+' : '-';
  const abs = Math.abs(minutes);
  const rest = abs % 60 ? `:${two(abs % 60)}` : '';
  return `UTC${sign}${Math.floor(abs / 60)}${rest}`;
}

/** «Times in Europe/Berlin (UTC+1)»: said once, in the header. */
export function zoneLabel(now: Date = new Date()): string {
  return `Times in ${ZONE.replace(/_/g, ' ')} (${offsetOf(now)})`;
}

/** Release → its version number, from the versions loaded so far. */
export type Generations = ReadonlyMap<string, number | null>;

/**
 * The versions with those marked that have no page: the one a site is made with, and every return to such a version.
 * «Live» would be wrong for them: every address answers «not found». `entries`: newest first.
 */
export function withEmptyMarked<T extends Entry>(entries: readonly T[]): T[] {
  const empty = new Set<string>();
  const isEmpty = ({ event, rollbackTo }: T) =>
    event === 'init' || (event === 'rollback_full' && rollbackTo !== null && empty.has(rollbackTo));
  for (const entry of [...entries].reverse()) if (isEmpty(entry)) empty.add(entry.release);
  return entries.map((entry) => (empty.has(entry.release) ? { ...entry, isEmpty: true } : entry));
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** «version 4», or «an earlier version» when its number is not loaded. */
function versionOf(release: string | null, generations: Generations): string {
  const n = release ? generations.get(release) : null;
  return typeof n === 'number' ? `version ${n}` : 'an earlier version';
}

/** What a version did, in a few words: «Published 3 pages», «Made version 4 live again». */
export function versionTitle(entry: Entry, generations: Generations): string {
  const count = entry.pages.length;
  switch (entry.event) {
    case 'init':
      return 'First version';
    case 'content_publish':
      return count ? `Published ${plural(count, 'page')}` : 'Published';
    case 'unpublish':
      return count ? `Took ${plural(count, 'page')} off` : 'Took pages off';
    case 'code_release':
      return 'Released code';
    case 'site_migration':
      return 'Released code';
    case 'rollback_full':
      if (entry.isEmpty) return 'Took the site offline';
      return `Made ${versionOf(entry.rollbackTo, generations)} live again`;
    case 'rollback_code':
      return 'Rolled the code back';
    default:
      return 'Published';
  }
}

/** The pages a version touched, at most four, then «and n more». */
export function pageList(pages: readonly string[]): string {
  if (pages.length <= 4) return pages.join(', ');
  return `${pages.slice(0, 3).join(', ')} and ${pages.length - 3} more`;
}

/** The line under the title: the pages, the rebuilt site, or the version it undid. */
export function versionSubtitle(entry: Entry, generations: Generations): string {
  if (entry.event === 'init') return 'No pages yet';
  if (entry.event === 'code_release') return 'Content unchanged';
  if (entry.event === 'site_migration') return 'Every page rebuilt';
  if (entry.event === 'rollback_full' || entry.event === 'rollback_code') {
    const undone = typeof entry.generation === 'number' ? entry.generation - 1 : null;
    return undone && undone > 0 ? `Undid version ${undone}` : '';
  }
  return pageList(entry.pages);
}

/** Whether a version is about the site's code (the cyan ink of the thread). */
export const isCodeVersion = (entry: Pick<HistoryEntry, 'event'>): boolean =>
  entry.event === 'code_release' || entry.event === 'site_migration' || entry.event === 'rollback_code';

/** The live version that made `entry` live again (a full rollback to it), or null. */
export function liveAgainAs<T extends Entry>(entry: Entry, entries: readonly T[]): T | null {
  const live = entries.find((e) => e.current);
  if (!live || live.release === entry.release) return null;
  return live.event === 'rollback_full' && live.rollbackTo === entry.release ? live : null;
}
