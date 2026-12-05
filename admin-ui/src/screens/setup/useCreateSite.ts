// "Create site and prepare preview": the one action of the one-step setup. It runs the steps the
// setup always had, in order, and stops at the first that fails, saying where:
//   save the draft → validate it whole (errors go to their fields) → add the site to the configuration
//   (finalize) → prepare its storage (initialize) → prepare the first preview (the normal operation).
// A step already done (a resumed setup) is skipped. Nothing is published.
import { ApiError } from '../../api/client';
import type { DraftView } from '../../api/types';
import { describe } from './useDraft';
import type { SetupDeps } from './useSetupActions';

type Step = 'finalize' | 'initialize' | 'preview';

/** Saves and validates the whole draft; null (with the field errors shown) when it is not valid. */
async function validated(deps: SetupDeps): Promise<DraftView | null> {
  // An added site is not edited here any more: its draft is used as it is.
  if (deps.draftRef.current?.finalized) return deps.draftRef.current;
  const saved = await deps.save();
  if (!saved || saved.finalized) return saved;
  const result = await deps.api.validateDraft(saved.id, 'all');
  if (result.valid) return saved;
  deps.setErrors(result.fields);
  deps.setProblems(result.problems);
  return null;
}

async function finalize(deps: SetupDeps, draft: DraftView): Promise<DraftView | null> {
  try {
    const result = await deps.api.finalizeDraft(draft.id, draft.revision, deps.project.revision);
    deps.keep(result.draft);
    deps.setRestartSteps((result.result.restart ?? []).filter((r) => r.command));
    await deps.reloadAll();
    return result.draft;
  } catch (error) {
    if (error instanceof ApiError && Object.keys(error.fields).length) deps.setErrors(error.fields);
    else if (error instanceof ApiError && error.code === 'CONFIG_CONFLICT') await deps.reloadAll();
    throw error;
  }
}

async function initialize(deps: SetupDeps, siteId: string) {
  await deps.api.initializeSite(siteId);
  await deps.loadRelease(siteId);
  await deps.refresh();
}

async function preview(deps: SetupDeps, draft: DraftView) {
  const started = await deps.api.prepareDraftPreview(draft.id);
  deps.keep(started.draft);
  deps.setFollow(null);
  deps.setJob(started.job);
}

function conflictMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === 'CONFIG_CONFLICT') {
    return 'The configuration file changed (another tab or an editor). It was reloaded; nothing was added. Try again.';
  }
  return describe(error);
}

async function runSteps(deps: SetupDeps, setStep: (step: Step) => void) {
  let draft = await validated(deps);
  if (!draft) return;
  if (!draft.finalized) {
    setStep('finalize');
    draft = (await finalize(deps, draft)) ?? draft;
  }
  const siteId = draft.finalized?.siteId;
  if (!siteId) return;
  if (!draft.storage) {
    setStep('initialize');
    await initialize(deps, siteId);
  }
  setStep('preview');
  await preview(deps, deps.draftRef.current ?? draft);
}

export function useCreateSite(deps: SetupDeps) {
  const onCreate = async () => {
    deps.setErrors({});
    deps.setProblems([]);
    deps.setActionError(null);
    if (!deps.form.name.trim()) {
      deps.setErrors({ name: 'Enter a site name.' });
      return;
    }
    let step: Step = 'finalize';
    deps.setBusy('create');
    try {
      await runSteps(deps, (next) => (step = next));
    } catch (error) {
      deps.setActionError({ step, message: conflictMessage(error) });
      await deps.refresh();
    } finally {
      deps.setBusy(null);
    }
  };
  return { onCreate };
}
