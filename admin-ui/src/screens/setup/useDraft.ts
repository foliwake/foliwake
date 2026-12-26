// The setup draft (src/admin/drafts.ts): loaded once per draft, adopted into the form, and saved with its
// revision. Someone else's change (another tab or window) is reported as a conflict, never overwritten.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useApp } from '../../app-context';
import { ApiError } from '../../api/client';
import { isInstalled, type DraftStage, type DraftView, type Job, type SiteIdRules } from '../../api/types';
import type { FieldErrors } from '../../forms/schema';
import { setupHash } from '../../routes';
import { replaceHash } from '../../shell/use-route';
import { emptyForm, formFromDraft, siteFromForm, type SetupForm } from './model';

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const describe = (error: unknown): string =>
  error instanceof ApiError
    ? `${error.message}${error.code && !/^HTTP_/.test(error.code) ? ` (${error.code})` : ''}`
    : error instanceof Error
      ? error.message
      : 'The request failed.';

/** The saved draft as last read or written; `draftRef` is current inside callbacks that outlive a render. */
export function useDraftRef() {
  const [draft, setDraft] = useState<DraftView | null>(null);
  const draftRef = useRef<DraftView | null>(null);
  const keep = useCallback((d: DraftView | null) => {
    draftRef.current = d;
    setDraft(d);
  }, []);
  return { draft, draftRef, keep };
}

type DraftRef = ReturnType<typeof useDraftRef>;
type Follow = { state: 'lost' | 'unreachable'; jobId: string } | null;

/** The setup form and its stage, adopted from the saved draft. */
export function useDraft(
  draftId: string | null,
  { keep }: DraftRef,
  loadRelease: (siteId: string) => Promise<void>,
  setJob: (job: Job | null) => void,
  setFollow: (follow: Follow) => void,
) {
  const { api, project, plugins } = useApp();
  const installed = useMemo(() => plugins.plugins.filter(isInstalled), [plugins]);
  const managed = Boolean(project.addresses);
  const [rules, setRules] = useState<SiteIdRules | null>(null);
  const [loading, setLoading] = useState(Boolean(draftId));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<SetupForm>(() =>
    emptyForm(project, installed.find((p) => p.id === 'local-markdown') ?? installed[0]),
  );
  const [stage, setStage] = useState<DraftStage>('website');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [problems, setProblems] = useState<string[]>([]);
  const [banner, setBanner] = useState<{ kind: 'conflict' | 'error' | 'info'; message: string } | null>(null);

  const plugin = installed.find((p) => p.id === form.plugin);
  const site = useMemo(() => siteFromForm(form, { managed, plugin }), [form, managed, plugin]);
  const set = useCallback((patch: Partial<SetupForm>) => setForm((f) => ({ ...f, ...patch })), []);

  const adopt = useCallback(
    (d: DraftView, r: SiteIdRules | null) => {
      keep(d);
      setForm(formFromDraft(d, project, installed, r));
      setStage(d.stage);
      if (d.finalized) void loadRelease(d.finalized.siteId);
      if (d.operation?.kind === 'preview' && d.operation.siteId && d.operation.jobId) {
        const { siteId, jobId } = d.operation;
        api.operation(siteId, jobId).then(
          (j) => {
            setFollow(null);
            setJob(j);
          },
          (error) => {
            setJob(null);
            setFollow({ state: error instanceof ApiError && error.status === 404 ? 'lost' : 'unreachable', jobId });
          },
        );
      }
    },
    [api, installed, keep, loadRelease, project],
  );
  useDraftLoad(draftId, adopt, setRules, setLoadError, setLoading);
  return {
    rules,
    managed,
    loading,
    loadError,
    form,
    set,
    site,
    stage,
    setStage,
    errors,
    setErrors,
    problems,
    setProblems,
    banner,
    setBanner,
    adopt,
  };
}

/** Reads the draft once per draft (the screen is keyed by the draft ID) and the site ID rules. */
function useDraftLoad(
  draftId: string | null,
  adopt: (d: DraftView, r: SiteIdRules | null) => void,
  setRules: (rules: SiteIdRules | null) => void,
  setLoadError: (error: string | null) => void,
  setLoading: (loading: boolean) => void,
) {
  const { api } = useApp();
  useEffect(() => {
    document.title = 'New site · Foliwake admin';
    let cancelled = false;
    void (async () => {
      const r = await api.siteIdRules().catch(() => null);
      if (cancelled) return;
      setRules(r);
      if (!draftId) return;
      try {
        const d = await api.draft(draftId);
        if (!cancelled) adopt(d, r);
      } catch (error) {
        if (!cancelled)
          setLoadError(
            error instanceof ApiError && error.code === 'DRAFT_UNKNOWN'
              ? 'This setup no longer exists: it was discarded or completed.'
              : describe(error),
          );
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // Loaded once per draft (the screen is keyed by the draft ID).
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}

type Banner = { kind: 'conflict' | 'error' | 'info'; message: string } | null;

/** Saving the draft with its revision; `refresh` reads it again after a failed action. */
export function useDraftSave(
  { draft, draftRef, keep }: DraftRef,
  { form, site, stage }: { form: SetupForm; site: Record<string, unknown>; stage: DraftStage },
  setBanner: (banner: Banner) => void,
  setErrors: (errors: FieldErrors) => void,
) {
  const { api } = useApp();
  const dirty = !draft || form.name.trim() !== draft.name || (!draft.finalized && stable(site) !== stable(draft.site));

  const refresh = useCallback(async () => {
    const d = draftRef.current;
    if (!d) return;
    try {
      keep(await api.draft(d.id));
    } catch {
      /* the next save reports it */
    }
  }, [api, keep]);

  /** Saves the setup (creates the draft on first save). Returns the saved draft, or null (the problem is shown). */
  const save = useCallback(
    async (nextStage?: DraftStage): Promise<DraftView | null> => {
      const current = draftRef.current;
      const target = nextStage ?? stage;
      if (current && !dirty && current.stage === target) return current;
      const body = { name: form.name.trim(), stage: target, ...(current?.finalized ? {} : { site }) };
      try {
        const saved = current
          ? await api.updateDraft(current.id, current.revision, body)
          : await api.createDraft({ ...body, site });
        if (!current) replaceHash(setupHash(saved.id));
        keep(saved);
        setBanner(null);
        return saved;
      } catch (error) {
        if (error instanceof ApiError && error.code === 'DRAFT_CONFLICT') {
          setBanner({
            kind: 'conflict',
            message:
              'This setup was changed in another tab or window, so nothing was saved here. Load the saved version to continue; the unsaved changes on this page will be replaced.',
          });
        } else {
          if (error instanceof ApiError && Object.keys(error.fields).length) setErrors(error.fields);
          setBanner({ kind: 'error', message: describe(error) });
        }
        return null;
      }
    },
    [api, dirty, form.name, keep, site, stage],
  );
  return { dirty, refresh, save };
}
