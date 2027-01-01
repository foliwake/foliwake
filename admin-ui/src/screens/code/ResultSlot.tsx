// The one result slot of the code strip: a Release or rollback this page started, while it runs and
// once when it ends. A finished release offers Undo (the previous code, confirmed like any rollback).
import { CircleAlert, CircleCheck, TriangleAlert } from 'lucide-react';
import { useRef } from 'react';

import { shortSha } from '@/lib/commit';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { withCode } from '@/components/problem-list';
import { Spinner } from '@/components/spinner';

import { when } from '@/lib/time';
import { RecoverAction } from '../../recovery/RecoverAction';
import type { CommitTarget } from '../../recovery/target';
import type { CodeRollout, Run } from './use-code-rollout';

const OK_STATES = ['done', 'committed', 'invalidation_pending', 'noop'];

type Outcome = { tone: 'running' | 'ok' | 'failed' | 'unknown'; text: string };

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
  if (isUnknown(run)) {
    return {
      tone: 'unknown',
      text: `Not known yet whether live changed: the ${what.toLowerCase()} got no answer from the storage.`,
    };
  }
  const failed = failure(run, what);
  if (failed) return { tone: 'failed', text: failed };
  if (!run.result) return null;
  return { tone: 'ok', text: success(run, liveSha) };
}

/** The commit was sent and its answer never came. */
const isUnknown = (run: Run): boolean => run.result?.state === 'commit_unknown';

const commitOfRun = (run: Run): CommitTarget => ({
  kind: 'commit',
  id: `code ${run.startedAt}`,
  operation: run.result?.operationId ?? null,
  of: 'live',
});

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

/** «Finish it» of a run whose answer never came; its result stays when the rollout moves on. */
function UnknownRun({ siteId, rollout }: { siteId: string; rollout: CodeRollout }) {
  const run = rollout.run;
  const last = useRef<Run | null>(null);
  const needed = run !== null && isUnknown(run);
  if (needed) last.current = run;
  if (!last.current) return null;
  return (
    <RecoverAction
      siteId={siteId}
      target={commitOfRun(last.current)}
      needed={needed}
      title={<p data-testid="rollout-result">{outcomeOf(last.current, null)?.text}</p>}
      onSettled={() => void rollout.reread()}
      announces={false}
      className="basis-full"
    />
  );
}

/**
 * What a release or rollback of this page that ended well warns of, one line each: the pages its languages leave
 * out, blocks shown as text. Under the strip, in the tone of a warning: the result itself stays a success.
 */
export function RunWarnings({ rollout }: { rollout: CodeRollout }) {
  const run = rollout.run;
  const ended = run ? outcomeOf(run, null) : null;
  const warnings = ended?.tone === 'ok' ? (run?.result?.warnings ?? []) : [];
  if (warnings.length === 0) return null;
  return (
    <Alert variant="warning" className="mb-6" role="status" data-testid="rollout-warnings">
      <TriangleAlert aria-hidden="true" />
      <AlertDescription>
        {warnings.map((warning) => (
          <p key={warning} className="break-words" data-testid="rollout-warning">
            {withCode(warning)}
          </p>
        ))}
      </AlertDescription>
    </Alert>
  );
}

export function ResultSlot({ siteId, rollout, onUndo }: { siteId: string; rollout: CodeRollout; onUndo: () => void }) {
  const run = rollout.run;
  const outcome = run ? outcomeOf(run, liveSha(rollout)) : null;
  const ready = rollout.view?.available ? rollout.view : null;
  const back = shortSha(ready?.rollbackTarget?.sourceRevision);
  const undo = outcome?.tone === 'ok' && run?.kind === 'release' && ready?.rollbackTarget;
  return (
    <div className="code-slot" role="status" data-tone={outcome?.tone}>
      {outcome && outcome.tone !== 'unknown' ? (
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
      <UnknownRun siteId={siteId} rollout={rollout} />
    </div>
  );
}
