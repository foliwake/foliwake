// The words of the dialog about old operations. Pure: test/admin-ui/old-operations-words.test.js runs it in node.
import type { DetailsApproval, DetailsNumbers, KeepDays } from '../../../api/operation-details';
import { amountText, daysText, plural, withOperation } from './words';

import { formatTime } from '@/lib/format';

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

/** The server's time and what it means for the age of an operation: a wrong clock makes them old at once. */
export function clockText({ report }: DetailsNumbers): string {
  const { keepDays, cutOff, scannedAt } = report;
  const read = `The operations were read at ${formatTime(scannedAt)} by the server’s clock.`;
  if (cutOff === null) return `${read} The setting of this website keeps everything, so none is old enough.`;
  const days = daysText(keepDays.value);
  return `${read} Old enough is what ended before ${formatTime(cutOff)}, more than ${days} earlier.`;
}

/** What is old enough; not that it can go while something is in the way. */
export function countText(numbers: DetailsNumbers): string {
  const total = removableTotal(numbers);
  if (total.operations > 0) {
    const count = `Lists of ${amountText(total)} are old enough: ${kindsText(numbers)}.`;
    return numbers.report.blocked === null ? count : `${count} None of them can go while that is so.`;
  }
  return (
    'No operation has lists that would go now. The newest releases, and operations with a pending cache refresh, ' +
    'keep theirs at any age.'
  );
}

/** Null: nothing is in the way. */
export function obstacleText({ isOwnDatabase, report }: DetailsNumbers): string | null {
  const [blocker] = report.blocked?.first ?? [];
  if (!blocker) return isOwnDatabase ? null : 'Nothing can be decided yet: this website has no operations.';
  const what = withOperation({ operation: blocker.operation, text: blocker.detail });
  return isOwnDatabase ? `Nothing can be removed now: ${what}.` : `Nothing can be decided here: ${what}.`;
}

export function meaningText(numbers: DetailsNumbers): string {
  const days = daysText(numbers.report.keepDays.value);
  const now = removableTotal(numbers).operations === 0 ? 'nothing goes now, but ' : 'these lists go now, and ';
  return (
    `If you say yes, ${now}the server goes on by itself from then on. It removes such lists when they are as old as ` +
    `the setting of this website says then (${days} now), and never when they are younger than ${days}.`
  );
}

/** What is approved, and apart from it what that and the setting mean together: the longer time of the two. */
export function standingText(setting: KeepDays, { keepDays }: Pick<DetailsApproval, 'keepDays'>): string {
  if (keepDays === 'forever') return 'Approved now: “keep everything”, whatever the setting of this website says.';
  const approved = `Approved now: lists are removed, but never before they are ${keepDays} days old.`;
  if (setting === 'forever') return `${approved} The setting of this website keeps everything, so none goes.`;
  const longer = Math.max(setting, keepDays);
  return `${approved} The setting of this website is ${setting} days, so they stay ${longer} days.`;
}

/** How it was decided: the stored name is an ID, which tells nobody anything. */
export const byText = (by: string): string => (by.startsWith('account:') ? 'decided here' : 'decided with the command');
