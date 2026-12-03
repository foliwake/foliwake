// What the setup buttons do: move between stages, continue, check, add the website, prepare storage and the
// preview, finish, save for later and discard. Every action saves the draft first (useDraft.ts).
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';

import { ApiError } from '../../api/client';
import type { DraftStage, DraftView, Job, RestartRequirement, SiteIdRules } from '../../api/types';
import type { AppState } from '../../app-context';
import type { FieldErrors } from '../../forms/schema';
import { siteHash } from '../../routes';
import { STAGES, stageIndex, type SetupForm } from './model';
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
  const { busy, setErrors, setProblems, draftRef, setBusy, save, setStage } = deps;
  const goTo = useCallback(
    async (next: DraftStage) => {
      if (busy) return;
      setErrors({});
      setProblems([]);
      if (draftRef.current) {
        setBusy('save');
        const saved = await save(next);
        setBusy(null);
        if (!saved) return;
      }
      setStage(next);
    },
    [busy, save],
  );
  return { goTo, ...stageActions(deps), ...leaveActions(deps), ...siteActions(deps), ...previewActions(deps) };
}

/** Continue to the next stage (validated on the server) and the read-only checks. */
function stageActions(deps: SetupDeps) {
  const { api, form, stage, setStage, setErrors, setProblems, setBusy, setBanner, save, keep, refresh } = deps;
  const onContinue = async () => {
    setErrors({});
    setProblems([]);
    if (stage === 'website' && !form.name.trim()) {
      setErrors({ name: 'Enter a website name.' });
      return;
    }
    const next = STAGES[stageIndex(stage) + 1]?.id;
    if (!next) return;
    setBusy('save');
    try {
      const saved = await save();
      if (!saved) return;
      if (!saved.finalized) {
        const v = await api.validateDraft(saved.id, stage);
        if (!v.valid) {
          setErrors(v.fields);
          setProblems(v.problems);
          return;
        }
      }
      if (await save(next)) setStage(next);
    } catch (error) {
      setBanner({ kind: 'error', message: describe(error) });
    } finally {
      setBusy(null);
    }
  };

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
  return { onContinue, onCheck };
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

/** Add the website to the configuration (finalize) and prepare its storage. */
function siteActions(deps: SetupDeps) {
  const { api, project, reloadAll, toast, setBusy, save, keep, refresh, draftRef, loadRelease } = deps;
  const { setFinalizeErrors, setActionError, setRestartSteps } = deps;
  const onFinalize = async () => {
    setFinalizeErrors(null);
    setActionError(null);
    setBusy('finalize');
    try {
      const saved = await save();
      if (!saved) return;
      const result = await api.finalizeDraft(saved.id, saved.revision, project.revision);
      keep(result.draft);
      setRestartSteps((result.result.restart ?? []).filter((r) => r.command));
      await reloadAll();
      toast(`${result.draft.name || result.result.siteId} was added to the configuration. Nothing was published.`);
    } catch (error) {
      if (error instanceof ApiError && Object.keys(error.fields).length)
        setFinalizeErrors({ fields: error.fields, problems: [] });
      else if (error instanceof ApiError && error.code === 'CONFIG_CONFLICT') {
        await reloadAll();
        setActionError({
          step: 'finalize',
          message:
            'The configuration file changed (another tab or an editor). It was reloaded; nothing was added. Try again.',
        });
      } else setActionError({ step: 'finalize', message: describe(error) });
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  const onInitialize = async () => {
    const siteId = draftRef.current?.finalized?.siteId;
    if (!siteId) return;
    setActionError(null);
    setBusy('initialize');
    try {
      await api.initializeSite(siteId);
      await loadRelease(siteId);
    } catch (error) {
      setActionError({ step: 'initialize', message: describe(error) });
    } finally {
      await refresh();
      setBusy(null);
    }
  };
  return { onFinalize, onInitialize };
}

/** Prepare the preview and finish the setup. */
function previewActions(deps: SetupDeps) {
  const { api, reloadAll, navigate, setBusy, keep, refresh, draftRef, setFollow, setJob, setActionError } = deps;
  const onPreview = async () => {
    const d = draftRef.current;
    if (!d) return;
    setActionError(null);
    setBusy('preview');
    try {
      const started = await api.prepareDraftPreview(d.id);
      keep(started.draft);
      setFollow(null);
      setJob(started.job);
    } catch (error) {
      setActionError({ step: 'preview', message: describe(error) });
      await refresh();
    } finally {
      setBusy(null);
    }
  };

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
  return { onPreview, onFinish };
}
