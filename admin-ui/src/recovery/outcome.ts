// What came of a recovery, in words, for the place that asked: closed, nothing left to do, refused because the
// site is busy, or not finished with the reason and the next step. Pure (no React).
import type { CoreOperation } from '../api/core';
import type { EngineOperation, EngineStatus, RecoveryAnswer } from '../api/recovery-types';
import { isActive, isStopped } from '../operation-state';
import { type RecoveryTarget, commitOf, isOpen, wentThrough } from './target';

export interface Outcome {
  /**
   * `done`: settled, whatever it came to; `nothing`: it had been settled already; `busy`: refused, the site is in
   * use; `failed`: still unfinished; `lost`: no answer came, and it still looks unfinished.
   */
  kind: 'done' | 'nothing' | 'busy' | 'failed' | 'lost';
  text: string;
  /** The next step, when there is one. */
  next?: string;
}

/** Whether the place may ask again. */
export const mayRetry = (outcome: Outcome): boolean => outcome.kind !== 'done' && outcome.kind !== 'nothing';

const version = (generation: number | null | undefined): string =>
  typeof generation === 'number' ? ` Live is version ${generation}.` : '';

const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

const STILL_UNKNOWN: Outcome = {
  kind: 'failed',
  text: 'It is still not known whether it went through: the storage did not answer.',
  next: 'Check the storage on Settings, then finish it again.',
};

const NO_ANSWER: Outcome = {
  kind: 'lost',
  text: 'The server’s answer was lost, and this still looks unfinished.',
  next: 'Finish it again; what is settled already stays as it is.',
};

export const noAnswer = (): Outcome => NO_ANSWER;

/** A recorded operation as it is now. `settledHere`: this recovery settled it, not somebody before. */
export function operationOutcome(operation: CoreOperation, settledHere: boolean): Outcome {
  if (operation.state === 'unknown') return STILL_UNKNOWN;
  if (isStopped(operation)) return { ...NO_ANSWER, kind: 'failed', text: 'It is still unfinished.' };
  if (isActive(operation)) {
    return {
      kind: 'nothing',
      text: 'It is marked as running, so it was left alone.',
      next: 'If it stops, finish it here.',
    };
  }
  const kind = settledHere ? 'done' : 'nothing';
  const lead = settledHere ? 'Finished' : 'It was finished already';
  if (operation.state === 'succeeded') {
    const cache = operation.delivery?.state === 'pending' ? ' Its cache update is not complete yet.' : '';
    return { kind, text: `${lead}: it had gone through.${version(operation.result?.generation)}${cache}` };
  }
  const why = operation.error ? ` ${sentence(operation.error.message)}` : '';
  return {
    kind,
    text: `${lead}: it did not go through.${why}`,
    next: 'It was not started again. Start it again if you still need it.',
  };
}

function refreshPending(refresh: RecoveryAnswer['engine']['cacheRefresh']): Outcome {
  if (refresh.held > 0) {
    return {
      kind: 'failed',
      text: 'The cache update could not be sent: this website has no cache, or no purge token for it, now.',
      next: 'Set it in Settings › Addresses & access, then finish it again. The update stays recorded.',
    };
  }
  const why = refresh.reason ? `: ${refresh.reason}` : '';
  return {
    kind: 'failed',
    text: sentence(`The cache update is not complete yet${why}`),
    next: 'It stays recorded. Check that the cache runs, then finish it again.',
  };
}

export function cacheOutcome(answer: RecoveryAnswer): Outcome {
  const { cacheRefresh, live } = answer.engine;
  if (cacheRefresh.state === 'pending') return refreshPending(cacheRefresh);
  if (cacheRefresh.processed === 0) {
    return {
      kind: 'nothing',
      text: `Nothing was left to finish: no cache update is waiting.${version(live?.generation)}`,
    };
  }
  return { kind: 'done', text: `Cache update complete.${version(live?.generation)}` };
}

function closedCommit(commit: EngineOperation, of: 'live' | 'preview', live: string): string {
  if (wentThrough(commit)) return of === 'live' ? `it went live.${live}` : 'the preview was updated.';
  const where = of === 'live' ? 'it did not go live' : 'the preview was not updated';
  return `${where}.${live}`;
}

/** A commit of this server, from the engine's record of it. */
export function commitOutcome(
  status: EngineStatus,
  target: Extract<RecoveryTarget, { kind: 'commit' }>,
  settledHere: boolean,
): Outcome {
  const commit = commitOf(status, target);
  if (commit && isOpen(commit)) return STILL_UNKNOWN;
  const kind = settledHere ? 'done' : 'nothing';
  const lead = settledHere ? 'Finished' : 'It was settled since';
  const live = target.of === 'live' ? version(status.live?.generation) : '';
  if (!commit) return { kind, text: `${lead}.${live}` };
  const text = `${lead}: ${closedCommit(commit, target.of, live)}`;
  return wentThrough(commit)
    ? { kind, text }
    : { kind, text, next: 'Look at Pages and start it again if you need it.' };
}

/** Core's refusals that say another operation holds the site: nothing was changed. */
const BUSY = new Set(['STATE_LOCKED', 'STORAGE_MOVE_BUSY', 'BUSY']);

const REFUSED: Readonly<Record<string, string>> = {
  ROLE_FORBIDS: 'Your role does not allow this; nothing was changed.',
  FORBIDDEN: 'Your account does not cover this site; nothing was changed.',
};

/** The request was answered with an error. */
export function refusalOutcome(error: { code: string; message: string }): Outcome {
  if (BUSY.has(error.code)) {
    return {
      kind: 'busy',
      text: 'Another operation of this site is using it, so nothing was changed.',
      next: 'Wait until that one ends, then finish this again.',
    };
  }
  const refused = REFUSED[error.code];
  if (refused) return { kind: 'failed', text: refused };
  return {
    kind: 'failed',
    text: `It could not be finished. ${sentence(error.message)}`,
    next: 'It stays recorded. When the reason is gone, finish it again.',
  };
}
