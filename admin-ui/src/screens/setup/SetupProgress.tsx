// After "Create site and prepare preview": the sheet becomes the list of what was done (site created,
// storage ready, the preview being prepared) and, once the preview is ready, says so once with the one
// primary, Review pages. A failed step says why and offers to try again from where it stopped.
import { CircleCheck, CircleDashed, CircleX } from 'lucide-react';
import type { ReactNode } from 'react';

import type { DraftView, Job, ReleaseView, RestartRequirement } from '../../api/types';
import { ServeLimitation } from './serve-limitation';

import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

type StepState = 'done' | 'running' | 'failed' | 'waiting';

const PROGRESS_LABEL: Record<string, string> = {
  fetching: 'Fetching pages',
  checking: 'Checking pages',
  preparing: 'Building pages',
  ready: 'Ready',
};

function StepIcon({ state }: { state: StepState }) {
  if (state === 'done') return <CircleCheck className="text-success size-4" aria-hidden="true" />;
  if (state === 'running') return <Spinner className="size-4" />;
  if (state === 'failed') return <CircleX className="text-destructive size-4" aria-hidden="true" />;
  return <CircleDashed className="text-muted-foreground size-4" aria-hidden="true" />;
}

function Step({ state, testId, children }: { state: StepState; testId?: string; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2.5 py-1.5" data-state={state} data-testid={testId}>
      <span className="mt-0.5">
        <StepIcon state={state} />
      </span>
      <span>{children}</span>
    </li>
  );
}

function jobState(job: Job | null, prepared: boolean): StepState {
  if (job?.state === 'running') return 'running';
  if (job && job.state !== 'succeeded') return 'failed';
  return prepared ? 'done' : 'waiting';
}

function PreviewSteps({ job }: { job: Job | null }) {
  if (!job?.progress?.length || job.state !== 'running') return null;
  return (
    <ul className="text-muted-foreground mt-1 grid gap-0.5 text-xs">
      {job.progress.map((s) => (
        <li key={s.id} data-state={s.state}>
          {PROGRESS_LABEL[s.id] ?? s.id}: {s.state === 'running' ? 'in progress' : s.state}
        </li>
      ))}
    </ul>
  );
}

export interface SetupProgressProps {
  draft: DraftView;
  job: Job | null;
  follow: { state: 'lost' | 'unreachable'; jobId: string } | null;
  release: ReleaseView | null;
  busy: string | null;
  actionError: { step: string; message: string } | null;
  restartSteps: RestartRequirement[] | null;
  configFile: string;
  onCreate: () => void;
  onFinish: () => void;
}

/** A storage or preview step the admin's restart interrupted (recorded on the draft). */
function interruptedOf(draft: DraftView) {
  const last = draft.lastOperation;
  return last?.outcome === 'interrupted' && ['initialize', 'preview'].includes(last.kind) ? last : null;
}

/** The preview step's own line while it runs or when it could not be followed. */
function FollowLine({ job, follow }: { job: Job | null; follow: SetupProgressProps['follow'] }) {
  const note = 'text-muted-foreground block text-sm';
  if (follow?.state === 'lost') {
    return <span className={note}>Outcome unknown: the admin restarted. Try again if the preview is missing.</span>;
  }
  if (follow?.state === 'unreachable') return <span className={note}>No answer from the admin; still asking.</span>;
  if (job?.state === 'running') return <span className={note}>Running{job.stage ? ` · ${job.stage}` : ''}</span>;
  return null;
}

function previewOf(release: ReleaseView | null) {
  return release && release.available && release.preview ? release.preview : null;
}

function Title({ name, ready }: { name: string; ready: boolean }) {
  return (
    <p className="text-lg font-semibold" role="status">
      {ready ? `${name} is ready to review` : `Preparing ${name}`}
    </p>
  );
}

function Actions({ p, ready, running }: { p: SetupProgressProps; ready: boolean; running: boolean }) {
  const base = p.release?.links?.preview.base ?? null;
  if (ready) {
    return (
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2" data-testid="setup-preview-ready">
        <button
          type="button"
          className={buttonVariants({ size: 'lg' })}
          onClick={p.onFinish}
          disabled={p.busy !== null}
          data-testid="setup-finish"
        >
          Review pages
        </button>
        {base ? (
          <a className={linkClass} href={base} target="_blank" rel="noreferrer noopener">
            Open preview
          </a>
        ) : null}
      </div>
    );
  }
  if (running || p.busy === 'create') {
    return (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button type="button" className={buttonVariants({ size: 'lg' })} disabled>
          Preparing preview…
        </button>
        <p className="text-muted-foreground">You can leave; it keeps going.</p>
      </div>
    );
  }
  const again = Boolean(p.job || p.actionError || p.follow || interruptedOf(p.draft));
  return (
    <button
      type="button"
      className={buttonVariants({ size: 'lg' })}
      onClick={p.onCreate}
      disabled={p.busy !== null}
      data-testid="setup-continue"
    >
      {again ? 'Try again' : 'Prepare preview'}
    </button>
  );
}

export function SetupProgress(p: SetupProgressProps) {
  const { draft, job } = p;
  const name = draft.name || draft.finalized?.siteId || 'The site';
  const running = job?.state === 'running' && p.follow?.state !== 'unreachable';
  const prepared = previewOf(p.release);
  const ready = Boolean(prepared) && !running && (!job || job.state === 'succeeded');
  const preview = jobState(job, Boolean(prepared));
  return (
    <section
      className="bg-card grid gap-5 rounded-xl border p-5 md:p-7"
      aria-label="Progress"
      data-testid="setup-progress"
      data-state={p.follow?.state ?? job?.state ?? (prepared ? 'succeeded' : 'idle')}
    >
      <Title name={name} ready={ready} />
      <ol className="grid">
        <Step state="done" testId="setup-finalized">
          Site created: <code>{draft.finalized?.siteId}</code>
        </Step>
        <Step
          state={draft.storage ? 'done' : p.actionError?.step === 'initialize' ? 'failed' : 'waiting'}
          testId={draft.storage ? 'setup-storage-ready' : undefined}
        >
          Storage ready
        </Step>
        <Step state={p.actionError?.step === 'preview' ? 'failed' : preview}>
          {preview === 'done' ? 'Preview prepared' : 'Preparing the preview'}
          <PreviewSteps job={job} />
          {job && (job.state === 'failed' || job.state === 'cancelled') ? (
            <span className="text-destructive block text-sm">{job.message}</span>
          ) : null}
          <FollowLine job={job} follow={p.follow} />
        </Step>
      </ol>
      {interruptedOf(draft) ? (
        <p className="text-warning text-sm">Interrupted. {interruptedOf(draft)?.message}</p>
      ) : null}
      {p.actionError ? (
        <p className={cn('text-destructive text-sm')} role="alert">
          {p.actionError.message}
        </p>
      ) : null}
      <Actions p={p} ready={ready} running={running} />
      <ServeLimitation finalized steps={p.restartSteps} configFile={p.configFile} />
    </section>
  );
}
