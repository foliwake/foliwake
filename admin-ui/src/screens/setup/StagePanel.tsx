// The current stage of the setup: its form (Website, Content, Frontend, Hosting) or the Preview stage.
import type { Ref } from 'react';

import type {
  DraftStage,
  DraftView,
  Job,
  ProjectView,
  ReleaseView,
  RestartRequirement,
  SiteIdRules,
} from '../../api/types';
import type { FieldErrors } from '../../forms/schema';
import { STAGES, type SetupForm } from './model';
import { PreviewStage } from './PreviewStage';
import { ContentStage, FrontendStage, HostingStage, WebsiteStage } from './stages';

import { ErrorSummary } from '@/components/fields';
import { Note } from '@/components/note';
import { buttonVariants } from '@/components/ui/button';

/** What the stage forms receive (stages.tsx). */
export interface StageProps {
  form: SetupForm;
  set: (patch: Partial<SetupForm>) => void;
  errors: FieldErrors;
  draft: DraftView | null;
  site: Record<string, unknown>;
  busy: string | null;
  onCheck: (k: 'repository' | 'storage-access' | { source: string }) => void;
}

export function StagePanel({
  stage,
  index,
  meta,
  managed,
  draft,
  problems,
  headingRef,
  stageProps,
  rules,
  locked,
  busy,
  operationRunning,
  jobRunning,
  goTo,
  onContinue,
  preview,
}: {
  stage: DraftStage;
  index: number;
  meta: (typeof STAGES)[number];
  managed: boolean;
  draft: DraftView | null;
  problems: string[];
  headingRef: Ref<HTMLHeadingElement>;
  stageProps: StageProps;
  rules: SiteIdRules | null;
  locked: boolean;
  busy: string | null;
  operationRunning: boolean;
  jobRunning: boolean;
  goTo: (next: DraftStage) => Promise<void>;
  onContinue: () => Promise<void>;
  preview: PreviewProps;
}) {
  const { site, job, follow, release, finalizeErrors, actionError, restartSteps, project } = preview;
  const { onFinalize, onInitialize, onPreview, onFinish } = preview;
  return (
    <section className="bg-card min-w-0 rounded-xl border p-6 md:p-7" aria-labelledby="setup-stage-title">
      <div className="mb-2 flex items-baseline justify-between gap-3 [&_h2]:text-xl [&_h2]:outline-none">
        <h2 id="setup-stage-title" ref={headingRef} tabIndex={-1}>
          {meta.title}
        </h2>
        <span className="text-muted-foreground">
          {index + 1} of {STAGES.length}
        </span>
      </div>
      <p className="text-muted-foreground">
        {meta.id === 'website' && !managed
          ? 'Name the website, choose its stable ID and enter its live and preview host names.'
          : meta.intro}
      </p>
      {draft?.finalized && stage !== 'preview' ? (
        <Note title="This website exists now.">
          Its settings are changed on the website’s own screens; this step is read-only.
        </Note>
      ) : null}
      {problems.length > 0 ? <ErrorSummary title="The server reports problems:" problems={problems} /> : null}
      {stage === 'preview' ? (
        draft ? (
          <PreviewStage
            draft={draft}
            site={site}
            busy={busy}
            job={job}
            follow={follow}
            release={release}
            finalizeErrors={finalizeErrors}
            actionError={actionError}
            restartSteps={restartSteps}
            configFile={project.configFile}
            onFinalize={() => void onFinalize()}
            onInitialize={() => void onInitialize()}
            onPreview={() => void onPreview()}
            onFinish={() => void onFinish()}
            onStage={(s) => void goTo(s)}
          />
        ) : (
          <p className="text-muted-foreground">Save the setup first.</p>
        )
      ) : (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void onContinue();
          }}
        >
          <fieldset className="grid min-w-0 gap-4" disabled={locked}>
            <legend className="sr-only">{meta.title} settings</legend>
            {stage === 'website' ? <WebsiteStage {...stageProps} rules={rules} managed={managed} /> : null}
            {stage === 'content' ? <ContentStage {...stageProps} /> : null}
            {stage === 'frontend' ? <FrontendStage {...stageProps} /> : null}
            {stage === 'hosting' ? <HostingStage {...stageProps} /> : null}
          </fieldset>
          <div className="mt-5 flex justify-between gap-3 border-t pt-4">
            {index > 0 ? (
              <button
                type="button"
                className={buttonVariants({ variant: 'outline' })}
                onClick={() => void goTo(STAGES[index - 1]!.id)}
                disabled={busy !== null}
              >
                Back
              </button>
            ) : (
              <span />
            )}
            <button type="submit" className={buttonVariants()} disabled={busy !== null || operationRunning}>
              {busy === 'save' ? 'Saving…' : 'Continue'}
            </button>
          </div>
        </form>
      )}
      {stage === 'preview' && index > 0 ? (
        <div className="mt-5 flex justify-between gap-3 border-t pt-4">
          <button
            type="button"
            className={buttonVariants({ variant: 'outline' })}
            onClick={() => void goTo('hosting')}
            disabled={busy !== null || jobRunning}
          >
            Back
          </button>
        </div>
      ) : null}
    </section>
  );
}

/** What the Preview stage shows and does. */
export interface PreviewProps {
  site: Record<string, unknown>;
  job: Job | null;
  follow: { state: 'lost' | 'unreachable'; jobId: string } | null;
  release: ReleaseView | null;
  finalizeErrors: { fields: FieldErrors; problems: string[] } | null;
  actionError: { step: 'finalize' | 'initialize' | 'preview' | 'finish'; message: string } | null;
  restartSteps: RestartRequirement[] | null;
  project: ProjectView;
  onFinalize: () => Promise<void>;
  onInitialize: () => Promise<void>;
  onPreview: () => Promise<void>;
  onFinish: () => Promise<void>;
}
