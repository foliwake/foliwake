// The words of the path strip's count lines (moved out of path-state.ts): «N pages waiting» in card 1,
// card 2's comparison with live and card 3 when nothing differs. Pure: test/admin-ui/path-state.test.js.
import type { Step1 } from './path-state';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * «4 pages waiting: 2 changed · 1 new · 1 fetched, not in the preview yet» (zero parts left out), or null when
 * nothing waits. `fetched`: pages a sync already took from the sources that the preview does not have yet.
 * `noun`: what waits (waitingNoun). `dataUpdated`: pages that show older data than there is now, in the words of
 * their mark.
 */
export function countLine(
  counts: { changed: number; new: number; removed: number; unknown?: number },
  fetched = 0,
  noun = 'page',
  dataUpdated = 0,
): string | null {
  const parts: Array<[number, string]> = [
    [counts.changed, 'changed'],
    [counts.new, 'new'],
    [counts.removed, 'removed'],
    [counts.unknown ?? 0, 'unchecked'],
    [fetched, 'fetched, not in the preview yet'],
    [dataUpdated, 'data updated'],
  ];
  const shown = parts.filter(([n]) => n > 0);
  const total = shown.reduce((sum, [n]) => sum + n, 0);
  if (total === 0) return null;
  return `${plural(total, noun)} waiting: ${shown.map(([n, word]) => `${n} ${word}`).join(' · ')}`;
}

/** What waits: pages, or edits once a table is among them. */
export const waitingNoun = (one: Pick<Step1, 'tables'>): string => (one.tables > 0 ? 'edit' : 'page');

const DATA_NOT_KNOWN = 'Whether files in Media or collections changed could not be told.';

/** Card 1's count line, decided from the state and the waiting pages; it says when the newer data is not known. */
export function statusLine(one: Step1, short: string): string | null {
  const line = countedLine(one, short);
  const isAnswer = !['checking', 'busy', 'running'].includes(one.state);
  if (one.dataUpdated !== null || !isAnswer) return line;
  return line === null ? DATA_NOT_KNOWN : `${line}. ${DATA_NOT_KNOWN}`;
}

function countedLine(one: Step1, short: string): string | null {
  const count = countLine(one.counts, one.fetched, waitingNoun(one), one.dataUpdated ?? 0);
  if (one.state === 'checking') return `Checking ${short}…`;
  if (one.state === 'busy') return 'Already being fetched (CLI or another tab)…';
  if (one.state === 'running')
    return count ? `${count}: being taken into the preview` : 'Taking the latest edits into the preview';
  if (count) return count;
  if (one.state === 'none') return `No new edits in ${short}`;
  if (one.state === 'unsupported') return null;
  return one.total === null ? null : `No new edits in ${short}`;
}

/** Card 2's comparison with live: how many pages differ, and the pages still waiting before it. */
export function previewDiffLine(differing: number, waiting: number): string {
  if (differing > 0) return `${plural(differing, 'page')} ${differing === 1 ? 'differs' : 'differ'} from live`;
  if (waiting > 0) return `Matches live; ${plural(waiting, 'page')} waiting in step 1`;
  return 'Matches live';
}

/** Card 3 when nothing differs: nothing to publish, or nothing yet while pages wait to be taken in. */
export function nothingToPublish(waiting: number): string {
  if (waiting === 0) return 'Nothing to publish: the preview matches live';
  return `Nothing to publish yet: ${plural(waiting, 'page')} ${waiting === 1 ? 'waits' : 'wait'} to be taken into the preview`;
}
