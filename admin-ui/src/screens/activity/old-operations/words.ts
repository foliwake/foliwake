// The words about the long lists of old operations. Pure: test/admin-ui/old-operations-words.test.js runs it in node.
import type {
  DetailsCleaning,
  DetailsDecision,
  DetailsProblem,
  KeepDays,
  OperationDetailsView,
} from '../../../api/operation-details';

import type { LatestChoice } from './follow-decision';

import { when } from '@/lib/time';

export const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;

export function sizeText(bytes: number): string {
  const megabytes = bytes / 1e6;
  if (megabytes < 0.1) return 'less than 0.1 MB';
  return `${megabytes < 100 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`;
}

export const amountText = ({ operations, bytes }: { operations: number; bytes: number }): string =>
  `${plural(operations, 'operation')} (${sizeText(bytes)})`;

export const withOperation = ({ operation, text }: { operation: string | null; text: string }): string =>
  operation === null ? text : `operation ${operation}: ${text}`;

/**
 * The one quiet line; null: nobody has to be asked. It tells what the server counted when it last looked, by the
 * setting of that time, and not what is true now.
 */
export function dueText({ due, keepDays }: OperationDetailsView): string | null {
  if (due === null) return null;
  const { operations, bytes, at, obstacle } = due;
  const old = `with details older than ${due.keepDays} days (${sizeText(bytes)})`;
  const blocked = obstacle && withOperation({ operation: obstacle.operation, text: obstacle.reason });
  const parts = [
    `When the server last looked, ${when(at)}, it counted ${plural(operations, 'operation')} ${old}.`,
    blocked ? `Nothing could be removed then: ${blocked}.` : '',
    due.keepDays === keepDays.value ? '' : `The setting is ${daysText(keepDays.value)} now.`,
  ];
  return parts.filter(Boolean).join(' ');
}

const UNLOCK = 'If that process is surely gone, run `foliwake operation recover --break-lock` where the server runs.';

export function problemText({ kind, since, seenAt, operation, reason }: DetailsProblem): string {
  const what = withOperation({ operation, text: reason });
  if (kind === 'waiting') {
    return `The details of old operations could not be looked at or removed since ${when(since)}: ${what}.`;
  }
  if (seenAt === null) return `The details of old operations cannot be removed now: ${what}.`;
  if (kind === 'held') {
    return `The server could remove no old details by itself when it last looked, ${when(seenAt)}: ${what}.`;
  }
  if (kind === 'locked') return `When the server last looked, ${when(seenAt)}, ${what}. ${UNLOCK}`;
  return `The details of old operations could not be removed when the server last looked, ${when(seenAt)}: ${what}.`;
}

/** Why a removal ended early, by the journal. */
const ENDINGS: Record<string, string> = {
  stopped: 'it was stopped before the end',
  busy: 'it ended early, for something else worked on the site',
  blocked: 'it ended early, for something of the site was unfinished or unclear',
  'setting-changed': 'it ended early, for the setting was changed',
  'approval-changed': 'it ended early, for somebody decided otherwise',
  'clock-changed': 'it ended early, for the clock of the server was changed',
  failed: 'it ended early with an error',
};
const NO_ENDING = 'its end was not noted: it still runs elsewhere, or its process was stopped';

/** Whether the server removes by itself what is left: only then is it true that the rest goes later. */
const goesOn = ({ approval, keepDays, problem }: OperationDetailsView): boolean =>
  approval !== null && approval.keepDays !== 'forever' && keepDays.value !== 'forever' && problem === null;

function endingText({ ended }: DetailsCleaning, view: OperationDetailsView): string {
  if (ended === 'done') return '';
  if (ended === null) return `; ${NO_ENDING}`;
  const rest = goesOn(view) ? '. What was left goes later' : '';
  return `; ${ENDINGS[ended] ?? 'it ended early'}${rest}`;
}

function lastText(last: DetailsCleaning, view: OperationDetailsView): string {
  const { startedAt, previews, publications, syncs, bytes } = last;
  const amount = amountText({ operations: previews + publications + syncs, bytes });
  return ` Last removal ${when(startedAt)}: ${amount}${endingText(last, view)}.`;
}

const CHOICES = { remove: 'to remove old details', keep: 'to keep everything' } as const;

function runningText({ choice, since, step }: DetailsDecision): string {
  const chosen = `The choice of ${when(since)} ${CHOICES[choice]}`;
  if (step === 'asked') {
    const work = choice === 'remove' ? ': the operations are read again' : '';
    return `${chosen} is being carried out${work}. Nothing is approved yet.`;
  }
  return choice === 'remove' ? `${chosen} is approved. Removing now…` : `${chosen} is approved.`;
}

/** The decision that runs, or why the last one was not approved; null: the other lines say what holds. */
export function decisionText(decision: DetailsDecision | null): string | null {
  if (decision === null) return null;
  const { choice, since, end } = decision;
  if (end === null) return runningText(decision);
  if (end.isApproved === true) return null;
  const ended = end.isApproved === null ? 'has no clear end' : 'was not carried out';
  return `The choice of ${when(since)} ${CHOICES[choice]} ${ended}. ${end.text ?? ''}`.trim();
}

function latestText({ choice, status, text }: LatestChoice): string | null {
  if (status === 'sent') return `The choice ${CHOICES[choice]} is on its way…`;
  if (status === 'lost') return 'The answer of the server did not come. Asking it what became of the choice…';
  return text;
}

/**
 * The line about decisions. One that runs comes first. Then the choice that was sent from here last: while nobody knows
 * its outcome, no record of the server is about it, and one of an earlier decision never is.
 */
export function lineText(decision: DetailsDecision | null, latest: LatestChoice | null): string | null {
  const recorded = decisionText(decision);
  if (latest === null || (decision !== null && decision.end === null)) return recorded;
  const isSettled = latest.status === 'approved' || latest.status === 'refused';
  const isEarlier = decision?.since === latest.earlier;
  return isSettled && !isEarlier ? (recorded ?? latest.text) : latestText(latest);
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
  const { approval, lastCleaning, decision } = view;
  if (approval === null && lastCleaning === null) return null;
  const isRemoving = decision?.choice === 'remove' && decision.step !== 'ended';
  const last = lastCleaning === null || isRemoving ? '' : lastText(lastCleaning, view);
  return `${standingText(view) ?? 'Details of old operations were removed.'}${last}`;
}

export const daysText = (keepDays: KeepDays): string =>
  keepDays === 'forever' ? '“keep everything”' : `${keepDays} days`;
