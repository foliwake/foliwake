// What the setup buttons do besides Create (useCreateSite.ts): check, finish, save for later and discard.
// Every action saves the draft first (useDraft.ts).
import { type Dispatch, type MutableRefObject, type SetStateAction } from 'react';

import { ApiError } from '../../api/client';
import type { DraftStage, DraftView, Job, RestartRequirement, SiteIdRules } from '../../api/types';
import type { AppState } from '../../app-context';
import type { FieldErrors } from '../../forms/schema';
import { siteHash } from '../../routes';
import type { SetupForm } from './model';
import { describe } from './useDraft';

type Set<T> = Dispatch<SetStateAction<T>>;

export interface SetupDeps {
  api: AppState['api'];
  project: AppState['project'];
  toast: AppState['toast'];
  navigate: AppState['navigate'];
  reloadAll: AppState['reloadAll'];
  onLeave: () => void;
  form: SetupForm;
  stage: DraftStage;
  setStage: Set<DraftStage>;
  rules: SiteIdRules | null;
  setErrors: Set<FieldErrors>;
  setProblems: Set<string[]>;
  busy: string | null;
  setBusy: Set<string | null>;
  setBanner: Set<{ kind: 'conflict' | 'error' | 'info'; message: string } | null>;
  draftRef: MutableRefObject<DraftView | null>;
  keep: (d: DraftView | null) => void;
  adopt: (d: DraftView, r: SiteIdRules | null) => void;
  save: (nextStage?: DraftStage) => Promise<DraftView | null>;
  refresh: () => Promise<void>;
  loadRelease: (siteId: string) => Promise<void>;
  setJob: Set<Job | null>;
  setFollow: Set<{ state: 'lost' | 'unreachable'; jobId: string } | null>;
  setFinalizeErrors: Set<{ fields: FieldErrors; problems: string[] } | null>;
  setActionError: Set<{ step: 'finalize' | 'initialize' | 'preview' | 'finish'; message: string } | null>;
  setRestartSteps: Set<RestartRequirement[] | null>;
  setConfirmDiscard: Set<boolean>;
}

export function useSetupActions(deps: SetupDeps) {
  return { ...checkActions(deps), ...leaveActions(deps), ...finishActions(deps) };
}

/** The read-only checks of a group (on the saved draft). */
function checkActions(deps: SetupDeps) {
  const { api, setErrors, setProblems, setBusy, setBanner, save, keep, refresh } = deps;
  const onCheck = async (kind: 'repository' | 'storage-access' | { source: string }) => {
    const key = typeof kind === 'string' ? kind : `source:${kind.source}`;
    setErrors({});
    setProblems([]);
    setBusy(`check:${key}`);
    try {
      const saved = await save();
      if (!saved) return;
      const result = await api.checkDraft(saved.id, kind);
      keep(result.draft);
      if (result.check.stale)
        setBanner({ kind: 'info', message: 'The settings changed while the check ran; check again.' });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'DRAFT_INCOMPLETE') setErrors(error.fields);
      setBanner({ kind: 'error', message: describe(error) });
      await refresh();
    } finally {
      setBusy(null);
    }
  };
  return { onCheck };
}

/** Save for later, discard (or close) the setup, and load the saved version after a conflict. */
function leaveActions(deps: SetupDeps) {
  const { api, toast, onLeave, setBusy, save, draftRef, setConfirmDiscard, setBanner, adopt, rules, setErrors } = deps;
  const saveLater = async () => {
    setBusy('save');
    const saved = await save();
    setBusy(null);
    if (!saved) return;
    toast(`Setup of “${saved.name || 'the website'}” saved. Continue it from Unfinished setups in the sidebar.`);
    onLeave();
  };

  const discard = async () => {
    const d = draftRef.current;
    setConfirmDiscard(false);
    if (!d) return onLeave();
    try {
      await api.discardDraft(d.id);
      toast(
        d.finalized
          ? `Setup closed. The website ${d.finalized.siteId} stays configured.`
          : 'Setup discarded. Nothing was added to the configuration.',
      );
      onLeave();
    } catch (error) {
      setBanner({ kind: 'error', message: describe(error) });
    }
  };

  const reloadSaved = async () => {
    const d = draftRef.current;
    if (!d) return;
    try {
      adopt(await api.draft(d.id), rules);
      setBanner(null);
      setErrors({});
    } catch (error) {
      setBanner({ kind: 'error', message: describe(error) });
    }
  };
  return { saveLater, discard, reloadSaved };
}

/** Finish: the setup is completed and the new site's Pages open. */
function finishActions(deps: SetupDeps) {
  const { api, reloadAll, navigate, setBusy, draftRef, setActionError } = deps;
  const onFinish = async () => {
    const d = draftRef.current;
    if (!d?.finalized) return;
    setBusy('finish');
    try {
      await api.completeDraft(d.id);
      await reloadAll();
      navigate(siteHash(d.finalized.siteId, 'pages'));
    } catch (error) {
      setActionError({ step: 'finish', message: describe(error) });
    } finally {
      setBusy(null);
    }
  };
  return { onFinish };
}
