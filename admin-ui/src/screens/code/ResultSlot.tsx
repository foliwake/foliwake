// The one result slot of the code strip: a Release or rollback this page started, while it runs and
// once when it ends. A finished release offers Undo (the previous code, confirmed like any rollback).
import { CircleAlert, CircleCheck } from 'lucide-react';

import { shortSha } from '@/lib/commit';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/spinner';

import { when } from '@/lib/time';
import type { CodeRollout, Run } from './use-code-rollout';

const OK_STATES = ['done', 'committed', 'invalidation_pending', 'noop'];

type Outcome = { tone: 'running' | 'ok' | 'failed'; text: string };

function failure(run: Run, what: string): string | null {
  if (run.error) return `${what} failed: ${run.error.message}`;
  const result = run.result;
  if (result && !OK_STATES.includes(result.state)) return `${what} refused: ${result.message ?? result.state}`;
  return null;
}

function success(run: Run, liveSha: string | null): string {
  const cache =
    run.result?.delivery?.state === 'pending'
      ? ' The cache is still updating; visitors may see the previous code for a moment.'
      : '';
  const sha = liveSha ?? 'The new code';
  if (run.kind === 'release') return `${sha} is live: every page was rebuilt with it.${cache}`;
  return `The previous code is live again${liveSha ? ` (${liveSha})` : ''}.${cache}`;
}

function outcomeOf(run: Run, liveSha: string | null): Outcome | null {
  const what = run.kind === 'release' ? 'Release' : 'Rollback';
  if (!run.finishedAt) return { tone: 'running', text: `${what} running since ${when(run.startedAt)}…` };
  const failed = failure(run, what);
  if (failed) return { tone: 'failed', text: failed };
  if (!run.result) return null;
  return { tone: 'ok', text: success(run, liveSha) };
}

/** The commit live runs now, short. */
export function liveSha(rollout: CodeRollout): string | null {
  const view = rollout.view;
  return view?.available ? shortSha(view.live?.sourceRevision) : null;
}

/** A release of this page that ended well: the stamp and Undo show. */
export function releasedHere(rollout: CodeRollout): boolean {
  const run = rollout.run;
  return Boolean(run && run.kind === 'release' && outcomeOf(run, null)?.tone === 'ok');
}

export function ResultSlot({ rollout, onUndo }: { rollout: CodeRollout; onUndo: () => void }) {
  const run = rollout.run;
  const outcome = run ? outcomeOf(run, liveSha(rollout)) : null;
  const ready = rollout.view?.available ? rollout.view : null;
  const back = shortSha(ready?.rollbackTarget?.sourceRevision);
  const undo = outcome?.tone === 'ok' && run?.kind === 'release' && ready?.rollbackTarget;
  return (
    <div className="code-slot" role="status" data-tone={outcome?.tone}>
      {outcome ? (
        <>
          {outcome.tone === 'running' ? <Spinner /> : null}
          {outcome.tone === 'ok' ? <CircleCheck className="text-success size-4 shrink-0" aria-hidden="true" /> : null}
          {outcome.tone === 'failed' ? (
            <CircleAlert className="text-destructive size-4 shrink-0" aria-hidden="true" />
          ) : null}
          <p data-testid={outcome.tone === 'running' ? 'rollout-running' : 'rollout-result'}>{outcome.text}</p>
          {undo ? (
            <Button type="button" variant="outline" className="ml-auto" data-testid="rollout-undo" onClick={onUndo}>
              Undo: make {back ?? 'the previous code'} live again
            </Button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
