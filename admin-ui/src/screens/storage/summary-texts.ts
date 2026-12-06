// The words of the Storage summary that do not need React: sizes, the stored count, the last check and the
// key variables' state. Kept apart so a test can read them without a browser. The copy says "files" (an
// owner's word); core says objects.
import type { StorageLastCheck, StorageSummary, StorageUsage } from '../../api/storage-types';
import { when } from '../../lib/time';

const UNITS = ['bytes', 'KB', 'MB', 'GB', 'TB'] as const;

/** "2.4 GB", "512 KB", "0 bytes": decimal units, one decimal below 10. */
export function formatBytes(bytes: number): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  if (unit === 0) return `${value} ${value === 1 ? 'byte' : 'bytes'}`;
  const shown = value < 10 ? value.toFixed(1).replace(/\.0$/, '') : Math.round(value).toString();
  return `${shown} ${UNITS[unit]}`;
}

/** "3,912 files" (one file, no files). */
export function fileCount(count: number): string {
  if (count === 1) return '1 file';
  return `${count.toLocaleString('en-US')} files`;
}

/** "3,912 files, 2.4 GB"; "at least …" when the count stopped at its limit. */
export function storedText(usage: StorageUsage | null): string {
  if (!usage) return 'Not counted yet. Check now counts the files.';
  const amount = `${fileCount(usage.objects)}, ${formatBytes(usage.bytes)}`;
  return usage.truncated ? `At least ${amount}` : amount;
}

/** What the last check found, in a few words. */
function checkVerdict(check: StorageLastCheck): string {
  if (check.read && check.write) return 'readable and writable';
  if (check.read) return 'readable, but writing failed';
  return 'could not be read';
}

/** "Today 10:20, readable and writable"; "checked by the move" after a move. */
export function lastCheckText(check: StorageLastCheck | null, now: Date = new Date()): string {
  if (!check) return 'Not checked yet';
  const at = when(check.at, now);
  const sentenceCase = at.charAt(0).toUpperCase() + at.slice(1);
  if (check.by === 'move') return `${sentenceCase}, checked by the move`;
  return `${sentenceCase}, ${checkVerdict(check)}`;
}

/** Whether the last check found a problem worth a warning tone. */
export function lastCheckFailed(check: StorageLastCheck | null): boolean {
  return check !== null && !(check.read && check.write);
}

export interface KeyRow {
  label: 'Key ID' | 'Secret';
  /** The variable's NAME; null when none is named. */
  name: string | null;
  state: 'set' | 'missing' | null;
}

/** The two key variables: names and set / missing, never a value. Null for local disk or hidden details. */
export function keyRows(summary: StorageSummary): KeyRow[] | null {
  if (!summary.keys) return null;
  return [
    { label: 'Key ID', name: summary.keyIdEnv ?? null, state: summary.keyIdEnv ? summary.keys.keyId : null },
    { label: 'Secret', name: summary.secretEnv ?? null, state: summary.secretEnv ? summary.keys.secret : null },
  ];
}

/** "Both set on the server", or which one is not. */
export function keysVerdict(rows: KeyRow[]): { ok: boolean; text: string } {
  const missing = rows.filter((row) => row.state !== 'set');
  if (missing.length === 0) return { ok: true, text: 'Both set on the server' };
  if (missing.length === 2) return { ok: false, text: 'Neither is set on the server' };
  const which = missing[0]?.label === 'Key ID' ? 'The key ID' : 'The secret';
  return { ok: false, text: `${which} is not set on the server` };
}
