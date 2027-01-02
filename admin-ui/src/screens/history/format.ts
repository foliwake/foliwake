// Times and names on History: publication times with their zone, the event labels and the name rules.
// Pure (no React): test/admin-ui/history-format.test.js runs it in node.
import type { HistoryEntry } from '../../api/types';

export const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function offsetOf(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const sign = minutes >= 0 ? '+' : '-';
  const abs = Math.abs(minutes);
  return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** "23 Oct 2026, 18:05 (Europe/Berlin, UTC+02:00)" — always with the zone. */
export function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const text = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  return `${text} (${ZONE}, ${offsetOf(date)})`;
}

/** "23 Oct 2026, 18:05" without the zone (the zone is stated once on the screen). */
export function shortWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

/** "Version 4 · " before the event (one noun for a published site release); empty when its number is unknown. */
export const versionPrefix = (entry: Pick<HistoryEntry, 'generation'>): string =>
  entry.generation === null ? '' : `Version ${entry.generation} · `;

export const EVENTS: Record<HistoryEntry['event'], string> = {
  init: 'First version',
  content_publish: 'Content published',
  unpublish: 'Pages removed',
  collection_withdraw: 'Versions of a collection withdrawn or answered again',
  code_release: 'Code released (content unchanged)',
  rollback_full: 'Earlier version made live again',
  rollback_code: 'Frontend code rolled back',
  site_migration: 'Frontend code released (pages rebuilt)',
  unknown: 'Published',
};

/** Longest name (code points); the server is authoritative and says so in `maxNameLength`. */
export const NAME_MAX = 120;
const NAME_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** The same rules as the server (src/history/names.ts validateName); null when valid. */
export function nameProblem(raw: string, max: number): string | null {
  const name = raw.normalize('NFC').trim();
  if (name === '') return 'Enter a name for this version.';
  if ([...name].length > max) return `Use at most ${max} characters.`;
  if (NAME_FORBIDDEN.test(name)) return 'Use a single line of ordinary text (no control or text-direction characters).';
  return null;
}
