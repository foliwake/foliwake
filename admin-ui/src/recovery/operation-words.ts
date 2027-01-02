// What a settled operation came to, by its kind: only some of them change live, and a deploy or a storage move
// that was closed may have done part of its work. Pure (no React).
import type { CoreOperation } from '../api/core';

interface KindWords {
  done: string;
  refused: string;
  /** It makes a version of live, so its recorded generation is one. */
  live?: true;
}

const LIVE: KindWords = { done: 'It went live', refused: 'It did not go live', live: true };
const PREVIEW: KindWords = { done: 'The preview was updated', refused: 'The preview was not updated' };

const WORDS: Readonly<Record<string, KindWords>> = {
  publish: LIVE,
  unpublish: LIVE,
  withdraw: LIVE,
  rollback: LIVE,
  'code.release': LIVE,
  'code.rollback': LIVE,
  preview: PREVIEW,
  unpreview: PREVIEW,
  sync: { done: 'The source was updated', refused: 'The source was not updated to the end' },
  create: { done: 'The site was created', refused: 'The site was not created to the end' },
  'code.prepare': { done: 'The code was prepared', refused: 'The code was not prepared' },
  'branches.update': { done: 'The branch preview was updated', refused: 'The branch preview was not updated' },
  'branches.remove': { done: 'The branch preview was removed', refused: 'The branch preview was not removed' },
  'branches.bootstrap': { done: 'Branch previews were prepared', refused: 'Branch previews were not prepared' },
};

/** Kinds of several steps: what the finished steps did stays, so nothing is said about the whole. */
const CLOSED: KindWords = { done: 'It had ended well', refused: 'It was closed before its end' };

export function settledText(operation: CoreOperation): string {
  const words = WORDS[operation.kind] ?? CLOSED;
  if (operation.state === 'cancelled') return 'It was cancelled.';
  if (operation.state !== 'succeeded') return `${words.refused}.`;
  if (operation.result?.state === 'noop') return 'Nothing had to change: it was like that already.';
  const generation = words.live ? operation.result?.generation : null;
  return typeof generation === 'number' ? `${words.done} as version ${generation}.` : `${words.done}.`;
}

/** The next step after one that did not go through. */
export function nextText(operation: CoreOperation): string {
  if (operation.kind === 'code.deploy') return 'What it had done stays: Code shows what is live and what waits.';
  return 'It was not started again. Start it again if you still need it.';
}
