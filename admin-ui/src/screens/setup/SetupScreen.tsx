// "Add site" as one sheet (`#/setup`, resume `#/setup/<draftId>`): Name, Pages, Code and Storage, then
// one primary, "Create site and prepare preview" (useCreateSite.ts).
//
// - The setup is a durable server-side draft (src/admin/drafts.ts): created on the first save,
//   revision-checked on every save (another tab's change is reported, never overwritten). Cancelling a
//   setup that was never saved creates nothing.
// - Checks run on the saved draft with the server's existing checks; a result applies only while its
//   connection fields are unchanged.
// - Only finalize writes the configuration; storage preparation initializes the existing bucket; the
//   preview is the normal preview operation. Nothing is published.
import { useState } from 'react';

import { useApp } from '../../app-context';
import type { RestartRequirement } from '../../api/types';
import type { FieldErrors } from '../../forms/schema';
import { DiscardDialog, SetupBanners, SetupHeader } from './SetupParts';
import { SetupProgress } from './SetupProgress';
import { SetupSheet } from './SetupSheet';
import { useCreateSite } from './useCreateSite';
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
  const [, setFinalizeErrors] = useState<{ fields: FieldErrors; problems: string[] } | null>(null);
  const [actionError, setActionError] = useState<{ step: 'finalize' | 'initialize' | 'preview' | 'finish'; message: string } | null>(null);
  // Restart steps the server returned when the website was added (null: not added in this tab).
  const [restartSteps, setRestartSteps] = useState<RestartRequirement[] | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const deps = { ...app, ...setup, ...setupJob, onLeave, draftRef, keep, save, refresh, busy, setBusy,
    setFinalizeErrors, setActionError, setRestartSteps, setConfirmDiscard };
  const actions = useSetupActions(deps);
  const { onCheck, onFinish, saveLater, discard, reloadSaved } = actions;
  const { onCreate } = useCreateSite(deps);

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

  const operationRunning = Boolean(draft?.operation) || jobRunning;
  const locked = busy !== null || operationRunning || Boolean(draft?.finalized);
  const stageProps = { form, set, errors, draft, site, busy, onCheck: (k: 'repository' | 'storage-access' | { source: string }) => void onCheck(k) };
  const title = draft && !draft.finalized && draft.name ? `Continue setting up ${draft.name}` : 'New site';

  return (
    <div className="grid gap-5" data-testid="setup-page">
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
      {draft?.finalized ? (
        <SetupProgress
          draft={draft}
          job={job}
          follow={follow}
          release={release}
          busy={busy}
          actionError={actionError}
          restartSteps={restartSteps}
          configFile={project.configFile}
          onCreate={() => void onCreate()}
          onFinish={() => void onFinish()}
        />
      ) : (
        <>
          {actionError ? (
            <p className="text-destructive text-sm" role="alert" data-testid="setup-finalize-errors">
              {actionError.message}
            </p>
          ) : null}
          <SetupSheet
            stageProps={stageProps}
            rules={rules}
            managed={managed}
            problems={problems}
            locked={locked}
            busy={busy}
            onCreate={() => void onCreate()}
          />
        </>
      )}
      {confirmDiscard ? <DiscardDialog draft={draft} setConfirmDiscard={setConfirmDiscard} discard={discard} /> : null}
    </div>
  );
}
