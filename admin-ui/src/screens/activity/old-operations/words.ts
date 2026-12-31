// The words about the long lists of old operations. Pure: test/admin-ui/old-operations-words.test.js runs it in node.
import type {
  DetailsCleaning,
  DetailsNumbers,
  DetailsProblem,
  KeepDays,
  OperationDetailsView,
} from '../../../api/operation-details';

import { when } from '@/lib/time';

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;

export function sizeText(bytes: number): string {
  const megabytes = bytes / 1e6;
  if (megabytes < 0.1) return 'less than 0.1 MB';
  return `${megabytes < 100 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`;
}

export const amountText = ({ operations, bytes }: { operations: number; bytes: number }): string =>
  `${plural(operations, 'operation')} (${sizeText(bytes)})`;

/** The one quiet line; null: nobody has to be asked. */
export function dueText({ due, keepDays }: OperationDetailsView): string | null {
  if (due === null) return null;
  const operations = plural(due.operations, 'operation');
  return `Details of ${operations} older than ${keepDays.value} days can go (${sizeText(due.bytes)}).`;
}

export function problemText({ kind, since, operation, reason }: DetailsProblem): string {
  const what = operation === null ? reason : `operation ${operation}: ${reason}`;
  if (kind === 'unclear') return `The details of old operations cannot be removed now: ${what}.`;
  return `The details of old operations could not be looked at or removed since ${when(since)}: ${what}.`;
}

function lastText({ startedAt, previews, publications, syncs, bytes, ended }: DetailsCleaning): string {
  const amount = amountText({ operations: previews + publications + syncs, bytes });
  const end = ended === 'done' ? '' : '; it stopped before the end, and the rest goes later';
  return ` Last removal ${when(startedAt)}: ${amount}${end}.`;
}

function standingText({ approval, keepDays, startsAt }: OperationDetailsView): string | null {
  if (keepDays.value === 'forever') return 'The details of all operations are kept, by the setting of this website.';
  if (approval === null) return null;
  if (approval.keepDays === 'forever') return 'The details of all operations are kept.';
  const days = Math.max(keepDays.value, approval.keepDays);
  const starts = startsAt === null ? '' : ` It begins ${when(startsAt)}, once it has run for a week without a break.`;
  return `The server removes the details of operations older than ${days} days by itself.${starts}`;
}

/** What holds now, and the last removal beside it; null: nothing was ever decided or removed. */
export function settingText(view: OperationDetailsView): string | null {
  const { approval, lastCleaning, isRemoving } = view;
  if (approval === null && lastCleaning === null) return null;
  const last = lastCleaning === null || isRemoving ? '' : lastText(lastCleaning);
  return `${standingText(view) ?? 'Details of old operations were removed.'}${last}`;
}

export function removableTotal({ report }: DetailsNumbers): { operations: number; bytes: number } {
  const { previews, publications, syncs } = report.removable;
  return {
    operations: previews.operations + publications.operations + syncs.operations,
    bytes: previews.bytes + publications.bytes + syncs.bytes,
  };
}

/** "3 previews, 1 publication and 2 syncs". */
export function kindsText({ report: { removable } }: DetailsNumbers): string {
  const { previews, publications, syncs } = removable;
  const first = `${plural(previews.operations, 'preview')}, ${plural(publications.operations, 'publication')}`;
  return `${first} and ${plural(syncs.operations, 'sync')}`;
}

/** How it was decided: the stored name is an ID, which tells nobody anything. */
export function byText(by: string): string {
  if (by === 'default:new-site') return 'the default of a new website';
  return by.startsWith('account:') ? 'decided here' : 'decided with the command';
}

export const daysText = (keepDays: KeepDays): string =>
  keepDays === 'forever' ? 'keep everything' : `${keepDays} days`;
