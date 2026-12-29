// What came of a recovery, in words, for the place that asked. Every text rests on what the engine recorded about
// that very target; without a record it says that it is not known. Pure (no React).
import { provenRefreshComplete } from '../../../src/operations/delivery';
import type { CoreOperation } from '../api/core';
import type { EngineOperation, EngineStatus, RecoveryAnswer } from '../api/recovery-types';
import type { LiveForSettle } from '../publication-state';
import { isActive } from '../operation-state';
import { nextText, settledText } from './operation-words';
import { type CacheTarget, type CommitTarget, commitOf, isOpen, wasRefused, wentThrough } from './target';

export interface Outcome {
  /**
   * `done`: settled, whatever it came to; `unknown`: no record says what came of it; `unread`: what would go live
   * could not be read, so nothing was sent; `busy`: refused, the site is in use; `failed`: still unfinished; `lost`:
   * no answer came, and it still looks unfinished.
   */
  kind: 'done' | 'unknown' | 'unread' | 'busy' | 'failed' | 'lost';
  text: string;
  /** The next step, when there is one. */
  next?: string;
}

/** Whether it is known what came of it: nothing is left to finish, and an older line saying otherwise goes. */
export const isSettled = (outcome: Outcome): boolean => outcome.kind === 'done';

/** Whether the place may ask again. */
export const mayRetry = ({ kind }: Outcome): boolean => kind === 'busy' || kind === 'failed' || kind === 'lost';

const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);
const withReason = (text: string, reason: string | null | undefined): string =>
  reason ? `${text} ${sentence(reason)}` : text;

const STILL_UNKNOWN: Outcome = {
  kind: 'failed',
  text: 'It is still not known whether it went through: the storage did not answer.',
  next: 'Check the storage on Settings, then finish it again.',
};

export const NO_ANSWER: Outcome = {
  kind: 'lost',
  text: 'The server’s answer was lost, and this still looks unfinished.',
  next: 'Finish it again; what is settled already stays as it is.',
};

const NO_RECORD: Outcome = {
  kind: 'unknown',
  text: 'It is not known what came of it: this server has no record of it.',
  next: 'History shows what is live, and Pages what is in the preview.',
};

/** The question had to be asked again, and its place on the screen is gone. */
export const ASK_AGAIN: Outcome = {
  kind: 'failed',
  text: 'Something else stopped on its way to live meanwhile, so nothing was changed.',
  next: 'Finish it again to see what may go live.',
};

export const unreadOutcome = (reason: string): Outcome => ({
  kind: 'unread',
  text: withReason('What may go live could not be read, so nothing was started.', reason),
  next: 'Reload this page when the reason is gone.',
});

/** A recorded operation as it is now. */
export function operationOutcome(operation: CoreOperation): Outcome {
  if (operation.state === 'unknown') return STILL_UNKNOWN;
  if (operation.abandoned || isActive(operation)) {
    return {
      kind: 'failed',
      text: 'It was left alone: it may still be running.',
      next: 'If it does not end, finish it again.',
    };
  }
  if (operation.state === 'succeeded') {
    const cache = operation.delivery?.state === 'pending' ? ' Its cache update is not complete yet.' : '';
    return { kind: 'done', text: `${settledText(operation)}${cache}` };
  }
  return {
    kind: 'done',
    text: withReason(settledText(operation), operation.error?.message),
    next: nextText(operation),
  };
}

/** What the durable state of live proves about the cache update of this release; null: nothing yet. */
export function provenCache(target: CacheTarget, live: LiveForSettle | null): Outcome | null {
  if (!live?.delivery) return null;
  const own = { siteRelease: target.release, generation: target.generation };
  const now = { release: live.release, generation: live.generation, delivery: live.delivery };
  const proof = provenRefreshComplete(own, now);
  if (proof?.supersededBy != null) {
    const text = `Live has moved on to version ${proof.supersededBy}, and no cache update is waiting any more.`;
    return { kind: 'done', text };
  }
  if (proof) return { kind: 'done', text: `Cache update complete for version ${target.generation}.` };
  const isOwn = live.release === target.release && live.generation === target.generation;
  if (isOwn && live.delivery.state === 'not_required') {
    return { kind: 'done', text: `Version ${target.generation} needs no cache update.` };
  }
  return null;
}

/** After an answer: proven, or why it is not complete. */
export function cacheOutcome(target: CacheTarget, live: LiveForSettle | null, answer: RecoveryAnswer): Outcome {
  const proven = provenCache(target, live);
  if (proven) return proven;
  const { cacheRefresh } = answer.engine;
  if (cacheRefresh.held > 0) {
    return {
      kind: 'failed',
      text: 'The cache update could not be sent: this website has no cache, or no purge token for it, now.',
      next: 'Set it in Settings › Addresses & access, then finish it again. The update stays recorded.',
    };
  }
  if (cacheRefresh.state === 'pending') {
    const why = cacheRefresh.reason ? `: ${cacheRefresh.reason}` : '';
    return {
      kind: 'failed',
      text: sentence(`The cache update is not complete yet${why}`),
      next: 'It stays recorded. Check that the cache runs, then finish it again.',
    };
  }
  return {
    kind: 'unknown',
    text: `It is not known whether the cache has version ${target.generation}: no record says so.`,
    next: 'Open live, and look at it through the cache.',
  };
}

function closedCommit(commit: EngineOperation, of: 'live' | 'preview'): Outcome {
  if (commit.state === 'noop') return { kind: 'done', text: 'Nothing had to change: it was like that already.' };
  if (wentThrough(commit)) {
    const version = typeof commit.generation === 'number' ? ` as version ${commit.generation}` : '';
    return { kind: 'done', text: of === 'live' ? `It went live${version}.` : 'The preview was updated.' };
  }
  const text = of === 'live' ? 'It did not go live.' : 'The preview was not updated.';
  return { kind: 'done', text: withReason(text, commit.message), next: 'Start it again on Pages if you need it.' };
}

/** A commit of this server, from the engine's record of it. */
export function commitOutcome(status: EngineStatus, target: CommitTarget): Outcome {
  const commit = commitOf(status, target);
  if (!commit) return NO_RECORD;
  if (isOpen(commit)) return STILL_UNKNOWN;
  if (wentThrough(commit) || wasRefused(commit)) return closedCommit(commit, target.of);
  return { kind: 'failed', text: 'It has not ended yet.', next: 'Look again in a moment.' };
}

/** Refused before anything was touched: the lock was not free, or the role may not. */
const UNTOUCHED: Readonly<Record<string, Outcome>> = {
  STATE_LOCKED: {
    kind: 'busy',
    text: 'Another operation of this site is using it, so nothing was changed.',
    next: 'Wait until that one ends, then finish this again.',
  },
  ROLE_FORBIDS: { kind: 'failed', text: 'Your role does not allow this; nothing was changed.' },
  FORBIDDEN: { kind: 'failed', text: 'Your account does not cover this site; nothing was changed.' },
};

export const wasUntouched = (error: { code: string }): boolean => error.code in UNTOUCHED;

/** The request was answered with an error. Only the refusals above say that nothing was changed. */
export const refusalOutcome = (error: { code: string; message: string }): Outcome =>
  UNTOUCHED[error.code] ?? {
    kind: 'failed',
    text: withReason('It is not finished.', error.message),
    next: 'Part of it may be done. When the reason is gone, finish it again.',
  };
