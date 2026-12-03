// "Add site" as one continuous, full-page journey (`#/setup`, resume
// `#/setup/<draftId>`): Website → Content → Frontend → Hosting → Preview.
//
// - The setup is a durable server-side draft (src/admin/drafts.ts): created on
//   the first save, revision-checked on every save (another tab's change is
//   reported, never overwritten). Cancelling a setup that was never saved
//   creates nothing.
// - Checks run on the saved draft with the server's existing checks; a result
//   applies only while its connection fields are unchanged.
// - Only "Add website" (finalize) writes the configuration; "Prepare storage"
//   initializes the existing bucket; "Prepare preview" runs the normal preview
//   operation. Nothing is published.
import { useEffect, useRef, useState } from 'react';

import { useApp } from '../../app-context';
import type { RestartRequirement } from '../../api/types';
import type { FieldErrors } from '../../forms/schema';
import { STAGES, stageIndex } from './model';
import { SetupDiagram } from './SetupDiagram';
import { DiscardDialog, SetupBanners, SetupHeader, StageNav } from './SetupParts';
import { StagePanel } from './StagePanel';
import { useDraft, useDraftRef, useDraftSave } from './useDraft';
import { useSetupActions } from './useSetupActions';
import { useSetupJob } from './useSetupJob';

import { buttonVariants } from '@/components/ui/button';
import { noticeBlockClass } from '@/lib/classes';

export function SetupScreen({ draftId, onLeave }: { draftId: string | null; onLeave: () => void }) {
  const app = useApp();
  const { project } = app;
  const draftState = useDraftRef();
  const { draft, draftRef, keep } = draftState;
  const setupJob = useSetupJob(draftRef, keep);
  const { job, setJob, follow, setFollow, release, loadRelease, jobRunning } = setupJob;
  const setup = useDraft(draftId, draftState, loadRelease, setJob, setFollow);
  const { rules, managed, loading, loadError, form, set, site, stage, errors, setErrors, problems, banner, setBanner } = setup;
  const { save, refresh } = useDraftSave(draftState, { form, site, stage }, setBanner, setErrors);
  const [busy, setBusy] = useState<string | null>(null);
  const [finalizeErrors, setFinalizeErrors] = useState<{ fields: FieldErrors; problems: string[] } | null>(null);
  const [actionError, setActionError] = useState<{ step: 'finalize' | 'initialize' | 'preview' | 'finish'; message: string } | null>(null);
  // Restart steps the server returned when the website was added (null: not added in this tab).
  const [restartSteps, setRestartSteps] = useState<RestartRequirement[] | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [stage]);

  const actions = useSetupActions({ ...app, ...setup, ...setupJob, onLeave, draftRef, keep, save, refresh, busy, setBusy,
    setFinalizeErrors, setActionError, setRestartSteps, setConfirmDiscard });
  const { goTo, onContinue, onCheck, onFinalize, onInitialize, onPreview, onFinish, saveLater, discard, reloadSaved } = actions;

  if (loading) {
    return (
      <p className="text-muted-foreground" role="status">
        Loading the saved setup…
      </p>
    );
  }
  if (loadError) {
    return (
      <div className={noticeBlockClass} role="alert">
        <h1>Setup not available</h1>
        <p>{loadError}</p>
        <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={onLeave}>
          Back to websites
        </button>
      </div>
    );
  }

  const index = stageIndex(stage);
  const meta = STAGES[index]!;
  const operationRunning = Boolean(draft?.operation) || jobRunning;
  const locked = busy !== null || operationRunning || Boolean(draft?.finalized);
  const stageProps = { form, set, errors, draft, site, busy, onCheck: (k: 'repository' | 'storage-access' | { source: string }) => void onCheck(k) };
  const title = draft ? `Continue setting up ${draft.name || 'a website'}` : 'Set up a website';

  const preview = { site, job, follow, release, finalizeErrors, actionError, restartSteps, project, onFinalize, onInitialize, onPreview, onFinish };

  return (
    <div className="grid max-w-6xl gap-5" data-testid="setup-page">
      <SetupHeader
        title={title}
        draft={draft}
        busy={busy}
        operationRunning={operationRunning}
        setConfirmDiscard={setConfirmDiscard}
        onLeave={onLeave}
        saveLater={saveLater}
      />
      <SetupBanners draft={draft} banner={banner} reloadSaved={reloadSaved} />
      <div className="grid items-start gap-6 md:grid-cols-[12rem_minmax(0,1fr)]">
        <StageNav stage={stage} busy={busy} jobRunning={jobRunning} goTo={goTo} />
        <StagePanel
          stage={stage}
          index={index}
          meta={meta}
          managed={managed}
          draft={draft}
          problems={problems}
          headingRef={headingRef}
          stageProps={stageProps}
          rules={rules}
          locked={locked}
          busy={busy}
          operationRunning={operationRunning}
          jobRunning={jobRunning}
          goTo={goTo}
          onContinue={onContinue}
          preview={preview}
        />
      </div>
      <SetupDiagram form={form} draft={draft} site={site} release={release} job={job} onStage={(s) => void goTo(s)} />
      {confirmDiscard ? (
        <DiscardDialog draft={draft} setConfirmDiscard={setConfirmDiscard} discard={discard} />
      ) : null}
    </div>
  );
}
