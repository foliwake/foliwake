// Which picture the viewer shows and which versions of it, one or two, without a screen: what each step and each answer
// makes of it. An answer counts only for the question that was asked last.
import type { MediaItem } from '../../../api/media-types';
import type { Failure } from '../use-answer';
import { type Pair, pairFor } from './version-pair';

export interface Shown {
  /** The number of the last question for a picture. */
  asked: number;
  id: string;
  /** Null while it is read. */
  item: MediaItem | null;
  failure: Failure | null;
  /** The version chosen; the window may show another one beside it (`inWindow`). */
  n: number;
  pair: Pair | null;
}

export type Step =
  | { kind: 'open'; asked: number; id: string; n: number }
  | { kind: 'read'; asked: number; item: MediaItem }
  | { kind: 'failed'; asked: number; failure: Failure }
  | { kind: 'choose'; n: number }
  | { kind: 'pick'; pane: number; n: number }
  /** Turns the comparison on or off; `isNarrow`: the window has room for one version. */
  | { kind: 'compare'; isNarrow: boolean };

/** The versions in the window, the main one last; a narrow one shows the two compared in turn. */
export function inWindow({ n, pair }: Pick<Shown, 'n' | 'pair'>, isNarrow: boolean): number[] {
  return pair === null || isNarrow ? [n] : [pair.left, pair.right];
}

/** The version that the header, the download and the zoom are about. */
export const mainOf = (shown: Pick<Shown, 'n' | 'pair'>, isNarrow: boolean): number =>
  inWindow(shown, isNarrow).at(-1)!;

function picked(now: Shown, pane: number, n: number): Shown {
  if (now.pair === null) return { ...now, n };
  const pair = pane === 0 ? { ...now.pair, left: n } : { ...now.pair, right: n };
  return { ...now, pair, n: pair.right };
}

function compared(now: Shown, isNarrow: boolean): Shown {
  const main = mainOf(now, isNarrow);
  if (now.pair !== null) return { ...now, pair: null, n: main };
  const pair = now.item && pairFor(now.item, main);
  return pair ? { ...now, pair, n: pair.right } : now;
}

export function next(now: Shown, step: Step): Shown {
  switch (step.kind) {
    case 'open':
      return { asked: step.asked, id: step.id, item: null, failure: null, n: step.n, pair: null };
    case 'read':
      return step.asked === now.asked ? { ...now, item: step.item, failure: null, n: step.item.current } : now;
    case 'failed':
      return step.asked === now.asked ? { ...now, failure: step.failure } : now;
    case 'choose':
      return { ...now, n: step.n };
    case 'pick':
      return picked(now, step.pane, step.n);
    case 'compare':
      return compared(now, step.isNarrow);
  }
}
