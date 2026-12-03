// The last setup stage: add the website to the configuration (finalize),
// prepare its storage (POST /api/sites/:id/initialize: existing bucket only,
// zero live pages), then prepare a first preview with the site's normal
// preview operation. Progress shows the stages the job reports and the real
// elapsed time; nothing is published.
import { type ReactNode, useEffect, useState } from 'react';

import type { DraftStage, DraftView, Job, ReleaseView, RestartRequirement } from '../../api/types';
import { type FieldErrors } from '../../forms/schema';
import { SOURCE_ID, STAGES, stageOfField } from './model';
import { currentCheck } from './stages';

import { ErrorSummary } from '@/components/fields';
import { Note } from '@/components/note';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { formatTime } from '@/lib/format';
import { cn } from '@/lib/utils';

const PROGRESS_LABEL: Record<string, string> = { fetching: 'Fetching content', checking: 'Checking pages', preparing: 'Preparing pages', ready: 'Ready' };

function elapsed(from: string, to: number): string {
  const s = Math.max(0, Math.round((to - Date.parse(from)) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export interface PreviewStageProps {
  draft: DraftView;
  site: Record<string, unknown>;
  busy: string | null;
  job: Job | null;
  /** The job could not be followed: `lost` (unknown to the admin now), `unreachable` (no answer to the last poll). */
  follow: { state: 'lost' | 'unreachable'; jobId: string } | null;
  release: ReleaseView | null;
  finalizeErrors: { fields: FieldErrors; problems: string[] } | null;
  actionError: { step: 'finalize' | 'initialize' | 'preview' | 'finish'; message: string } | null;
  /** Restart steps returned when the website was added in this tab (null: not added here, or the page was reloaded). */
  restartSteps: RestartRequirement[] | null;
  configFile: string;
  onFinalize: () => void;
  onInitialize: () => void;
  onPreview: () => void;
  onFinish: () => void;
  onStage: (stage: DraftStage) => void;
}

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-3 [&_h3]:mb-1.5">
      <span
        className={cn('grid size-7 place-items-center rounded-full border text-xs font-bold', done && 'border-primary bg-accent text-primary')}
        aria-hidden="true"
      >
        {done ? '✓' : n}
      </span>
      <div>
        <h3>
          {title}
          {done ? <span className="sr-only"> (done)</span> : null}
        </h3>
        {children}
      </div>
    </li>
  );
}

/** The configuration path quoted for a shell, as the server quotes it in its restart commands. */
const shellQuote = (file: string): string => (/[^\w./-]/.test(file) ? JSON.stringify(file) : file);

/** The exact command that makes the running listeners serve a newly added website. */
export const serveAllCommand = (configFile: string): string => `pnpm foliwake serve all --config ${shellQuote(configFile)}`;

/**
 * A known, unresolved workflow limitation, stated plainly: the live and preview listeners load the
 * websites when they start, and nothing restarts them for you. Shown on the whole Preview step (before
 * and after the website is added), with the exact command.
 */
export function ServeLimitation({ finalized, steps, configFile }: { finalized: boolean; steps: RestartRequirement[] | null; configFile: string }) {
  const commands = steps && steps.length > 0 ? steps : [{ action: 'Restart serve', reason: '', command: serveAllCommand(configFile) }];
  return (
    <div className="grid gap-2 [&_code]:block" data-testid="serve-limitation">
      <Note title="Known limitation: a restart is needed to serve this website." warning>
        <p>
          The live and preview servers load websites only when they start, and Foliwake does not restart them for you yet.{' '}
          {finalized ? 'Restart them now to serve this website' : 'Once the website is added, restart them to serve it'} (the admin keeps running):
        </p>
        <ul className="grid gap-1.5">
          {commands.map((c) => (
            <li key={c.command}>
              <code data-testid="serve-command">{c.command}</code>
              {c.reason ? <small className="text-muted-foreground"> {c.reason}</small> : null}
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground text-xs">
          Until then the preview and live addresses of this website do not answer. Preparing the preview and publishing do not need the restart.
        </p>
      </Note>
    </div>
  );
}

export function PreviewStage(p: PreviewStageProps) {
  const { draft, job } = p;
  const [now, setNow] = useState(() => Date.now());
  const unreachable = p.follow?.state === 'unreachable';
  const running = job?.state === 'running' && !unreachable;
  useEffect(() => {
    if (!running) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const finalized = draft.finalized;
  const storageReady = Boolean(draft.storage);
  const prepared = p.release && p.release.available && p.release.preview ? p.release.preview : null;
  const previewBase = p.release?.links?.preview.base ?? null;
  const previewMissing = p.release?.links?.preview.missing ?? null;
  const readiness = [
    { label: 'Content source', key: `source:${SOURCE_ID}` },
    { label: 'Frontend', key: 'repository' },
    { label: 'Hosting storage', key: 'storage-access' },
  ];
  const byStage = new Map<DraftStage, string[]>();
  for (const [field, message] of Object.entries(p.finalizeErrors?.fields ?? {})) {
    const stage = stageOfField(field);
    byStage.set(stage, [...(byStage.get(stage) ?? []), `${field}: ${message}`]);
  }
  const interrupted = draft.lastOperation?.outcome === 'interrupted' && ['initialize', 'preview'].includes(draft.lastOperation.kind) ? draft.lastOperation : null;
  const anyBusy = p.busy !== null || Boolean(draft.operation);
  return (
    <>
      <h3 className="mt-1 mb-2">Checks</h3>
      <ul className="mb-4 grid [&_li]:flex [&_li]:justify-between [&_li]:gap-3 [&_li]:border-b [&_li]:py-2.5" data-testid="setup-readiness">
        {readiness.map((r) => {
          const check = currentCheck(draft, p.site, r.key);
          return (
            <li key={r.key}>
              <span>{r.label}</span>
              {check ? (
                <Badge variant={check.ok ? 'good' : 'warning'}>{check.ok ? `Checked ${formatTime(check.checkedAt)}` : 'Check failed'}</Badge>
              ) : (
                <Badge variant="neutral">Not checked</Badge>
              )}
            </li>
          );
        })}
      </ul>
      {interrupted ? (
        <Note title="Interrupted." warning>
          {interrupted.message}
        </Note>
      ) : null}
      <ol className="grid gap-4">
        <Step n={1} title="Add the website" done={Boolean(finalized)}>
          {finalized ? (
            <p data-testid="setup-finalized">
              Added to the configuration {formatTime(finalized.at)} as <code>{finalized.siteId}</code>. Its settings are now edited on the website’s own screens.
            </p>
          ) : (
            <>
              <p>The server validates the complete configuration, including unique IDs, hosts, buckets and folders. Only a valid website is added.</p>
              <button type="button" className={buttonVariants()} onClick={p.onFinalize} disabled={anyBusy}>
                {p.busy === 'finalize' ? 'Adding…' : 'Add website'}
              </button>
            </>
          )}
          {p.actionError?.step === 'finalize' ? <p className="text-destructive text-sm" role="alert">{p.actionError.message}</p> : null}
          {byStage.size > 0 || (p.finalizeErrors?.problems.length ?? 0) > 0 ? (
            <div className="mt-2.5" role="alert" data-testid="setup-finalize-errors">
              <ErrorSummary title="The server refused the configuration. Nothing was added." problems={p.finalizeErrors?.problems ?? []} />
              {[...byStage.entries()].map(([stage, messages]) => (
                <div key={stage} className="flex items-start justify-between gap-3 border-t py-2.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:wrap-anywhere">
                  <ul>
                    {messages.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                  <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={() => p.onStage(stage)}>
                    Fix in {STAGES.find((s) => s.id === stage)?.title}
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </Step>
        <Step n={2} title="Prepare storage" done={storageReady}>
          {storageReady ? (
            <p data-testid="setup-storage-ready">
              {draft.storage?.state === 'already-initialized' ? `Storage was already prepared for this website (found ${formatTime(draft.storage?.at)}).` : `Storage prepared ${formatTime(draft.storage?.at)}: live was created with zero pages.`} Publishing happens later on the Pages screen.
            </p>
          ) : (
            <>
              <p>Binds the existing bucket and the state folder to this website and records an empty live version (zero pages). The bucket is not created and nothing is published.</p>
              <button type="button" className={buttonVariants()} onClick={p.onInitialize} disabled={!finalized || anyBusy}>
                {p.busy === 'initialize' || draft.operation?.kind === 'initialize' ? 'Preparing storage…' : 'Prepare storage'}
              </button>
            </>
          )}
          {p.actionError?.step === 'initialize' ? <p className="text-destructive text-sm" role="alert">{p.actionError.message}</p> : null}
        </Step>
        <Step n={3} title="Prepare a preview" done={Boolean(prepared) && !running}>
          <p>Reads the content source and prepares every page with the website code. Live stays unpublished.</p>
          {p.follow?.state === 'lost' ? (
            <div className="grid gap-1 rounded-lg border p-3 text-sm" data-testid="setup-progress" data-state="lost" aria-live="polite">
              <p>
                <Badge variant="warning">Outcome unknown</Badge>
              </p>
              <p>
                The admin no longer knows this preparation: it was probably restarted while the preview was being prepared. Nothing is assumed: the preview state below is what the server has
                now. Prepare the preview again if it is missing or older.
              </p>
            </div>
          ) : job && unreachable ? (
            <div className="grid gap-1 rounded-lg border p-3 text-sm" data-testid="setup-progress" data-state="unreachable" aria-live="polite">
              <p>
                <Badge variant="warning">No answer from the admin</Badge>
              </p>
              <p>The admin did not answer (it may have stopped or restarted). The outcome of this preparation is unknown until it answers again; this page keeps asking.</p>
            </div>
          ) : job ? (
            <div className="grid gap-1 rounded-lg border p-3 text-sm" data-testid="setup-progress" data-state={job.state} aria-live="polite">
              <p>
                <Badge variant={job.state === 'succeeded' ? 'good' : job.state === 'running' ? 'info' : 'warning'}>
                  {job.state === 'running' ? 'Running' : job.state === 'succeeded' ? 'Prepared' : job.state === 'cancelled' ? 'Cancelled' : 'Failed'}
                </Badge>{' '}
                {job.state === 'running'
                  ? `for ${elapsed(job.startedAt, now)}`
                  : job.finishedAt
                    ? `in ${elapsed(job.startedAt, Date.parse(job.finishedAt))}`
                    : null}
                {job.stage && job.state === 'running' ? <span className="text-muted-foreground"> · {job.stage}</span> : null}
              </p>
              {job.progress && job.progress.length > 0 ? (
                <ol className="mt-1.5 list-decimal pl-5 [&_[data-state=done]]:text-success [&_[data-state=failed]]:text-warning">
                  {job.progress.map((s) => (
                    <li key={s.id} data-state={s.state}>
                      {PROGRESS_LABEL[s.id] ?? s.id}: {s.state === 'running' ? 'in progress' : s.state}
                    </li>
                  ))}
                </ol>
              ) : null}
              {job.state === 'failed' || job.state === 'cancelled' ? (
                <p className="text-destructive text-sm">
                  {job.message}
                  {job.code ? <span className="text-muted-foreground"> ({job.code})</span> : null}
                </p>
              ) : null}
            </div>
          ) : null}
          {prepared && !running ? (
            <p data-testid="setup-preview-ready">
              Preview prepared {formatTime(prepared.at)}.{' '}
              {previewBase ? (
                <a className={buttonVariants()} href={previewBase} target="_blank" rel="noreferrer noopener">
                  Open preview
                </a>
              ) : (
                <span className="text-muted-foreground">{previewMissing ?? 'No preview address is configured.'}</span>
              )}
            </p>
          ) : null}
          <button
            type="button"
            className={buttonVariants({ variant: prepared ? 'outline' : 'default' })}
            onClick={p.onPreview}
            disabled={!storageReady || anyBusy || running}
          >
            {running ? 'Preparing preview…' : prepared ? 'Prepare again' : 'Prepare preview'}
          </button>
          {p.actionError?.step === 'preview' ? (
            <p className="text-destructive text-sm" role="alert">
              {p.actionError.message}
            </p>
          ) : null}
        </Step>
      </ol>
      <ServeLimitation finalized={Boolean(finalized)} steps={p.restartSteps} configFile={p.configFile} />
      <div className="mt-5 grid justify-items-start gap-1.5 border-t pt-4">
        <button type="button" className={buttonVariants()} onClick={p.onFinish} disabled={!finalized || anyBusy || running} data-testid="setup-finish">
          Finish setup
        </button>
        <small className="text-muted-foreground block text-xs">Opens the website’s Pages screen. Publishing stays a separate, reviewed step.</small>
        {p.actionError?.step === 'finish' ? <p className="text-destructive text-sm" role="alert">{p.actionError.message}</p> : null}
      </div>
    </>
  );
}
