// The result banner of «Take into preview» (design 2026-11-13 §3 result.*): the exact numbers of the
// finished preview job (`result.changes`), why they differ from the count the check promised, the
// files still being saved (deferred) with a way to fetch again, and that live is unchanged.
// role="status"; focus moves here only when this tab started the fetch.
import { Info, TriangleAlert } from 'lucide-react';
import { useEffect, useRef } from 'react';

import type { Job, ReleasePage } from '../../api/types';
import { StepIcon } from '../../components/operation-row';
import { resultSummary } from './path-state';
import { STEP_LABEL } from './step-labels';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { linkClass, textButtonClass } from '@/lib/classes';

export function TakeResult({ job, expected, pages, focus, busy, onDismiss, onFetchAgain }: { job: Job; expected: number | null; pages: readonly ReleasePage[]; focus: boolean; busy: boolean; onDismiss: () => void; onFetchAgain: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const summary = resultSummary(job, expected);
  useEffect(() => {
    if (focus && summary) ref.current?.focus();
    // Focus once, when the result appears.
  }, [job.id]);
  if (!summary) return null;
  const deferred = job.result?.changes?.deferred ?? [];
  const link = (pageId: string) => pages.find((p) => p.pageId === pageId)?.links.preview ?? null;
  return (
    <Alert ref={ref} tabIndex={-1} variant={deferred.length ? 'warning' : 'info'} className="mb-4 outline-none" role="status" data-testid="take-result" data-noop={String(summary.noop)}>
      {deferred.length ? <TriangleAlert aria-hidden="true" /> : <Info aria-hidden="true" />}
      <AlertTitle data-testid="take-result-title">{summary.title}</AlertTitle>
      <AlertDescription>
        {summary.mismatch ? <p data-testid="take-result-mismatch">{summary.mismatch}</p> : null}
        {job.progress?.length ? (
          <ul className="text-muted-foreground flex flex-wrap gap-x-3 text-xs" aria-label="Steps" data-testid="take-result-steps">
            {job.progress.map((step) => (
              <li key={step.id} className="inline-flex items-center gap-1" data-step={step.id} data-state={step.state}>
                <StepIcon state={step.state} />
                {STEP_LABEL[step.id]}
              </li>
            ))}
          </ul>
        ) : null}
        {deferred.map((d) => {
          const href = link(d.pageId);
          return (
            <p key={d.pageId} data-testid="take-result-deferred">
              Deferred:{' '}
              {href ? (
                <a className={linkClass} href={href} target="_blank" rel="noopener noreferrer">
                  {d.file}
                </a>
              ) : (
                <span className="font-mono text-xs">{d.file}</span>
              )}{' '}
              is still being saved to Google Drive; wait a moment, then fetch again. The preview keeps its previous version; it cannot go live until the next fetch.
            </p>
          );
        })}
        <p>
          Live is unchanged. {summary.noop ? '' : 'Select pages, then Publish…. '}
          {deferred.length ? (
            <>
              <button type="button" className={textButtonClass} onClick={onFetchAgain} disabled={busy}>
                Fetch again
              </button>{' '}
              ·{' '}
            </>
          ) : null}
          <button type="button" className={textButtonClass} onClick={onDismiss}>
            Dismiss
          </button>
        </p>
      </AlertDescription>
    </Alert>
  );
}
