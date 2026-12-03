// Draft + validate → save flow for the site-level forms (Frontend, Storage,
// Addresses). Values are kept on any failure (conflict, validation, network).
//
// Follow-up 2 (unsaved drafts and external changes): a draft belongs to the
// configuration revision it was started from (`baseRevision`) and survives a
// remount of the screen while the route stays the same (the app remounts a
// screen when the configuration revision changes). When the configuration
// changed outside this form — another tab, an editor, or another form's save —
// the draft is kept and a notice offers to re-read the settings; the draft is
// discarded only when the user chooses that. A save always sends the draft's
// own base revision, so a stale draft is refused by the server (409
// CONFIG_CONFLICT), never written over the newer file.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

import { splitFieldErrors, useApp, type SaveOutcome } from '../app-context';
import type { RawSiteConfig, SiteView } from '../api/types';
import type { FieldErrors } from '../forms/schema';

interface StoredDraft {
  draft: RawSiteConfig;
  baseRevision: string | null;
}
/** Unsaved drafts by site and form, kept while the dashboard runs and the route stays on the form. */
const drafts = new Map<string, StoredDraft>();

export function useSiteForm(site: SiteView, what: string, ownPaths: (path: string) => boolean, clientCheck: (raw: RawSiteConfig) => FieldErrors) {
  const app = useApp();
  const key = `${site.id}\0${what}`;
  const stored = drafts.get(key);
  const base = useRef<{ revision: string | null }>({ revision: stored ? stored.baseRevision : app.project.revision }).current;
  const latest = useRef({ site, revision: app.project.revision });
  latest.current = { site, revision: app.project.revision };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [draft, setDraftState] = useState<RawSiteConfig>(() => (stored ? structuredClone(stored.draft) : structuredClone(site.raw)));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  /** Increments when the draft is replaced from the file (screens with derived text fields re-sync). */
  const [generation, setGeneration] = useState(0);
  // The revision the server has now, when it differs from this form's base (null: not known to differ).
  const [externalRevision, setExternalRevision] = useState<string | null>(() => (stored && stored.baseRevision !== app.project.revision ? (app.project.revision ?? '') : null));

  const setDraft = useCallback(
    (update: RawSiteConfig | ((d: RawSiteConfig) => RawSiteConfig)) => {
      setDraftState((current) => {
        const next = typeof update === 'function' ? update(current) : update;
        drafts.set(key, { draft: next, baseRevision: base.revision });
        return next;
      });
    },
    [key, base],
  );

  // A remount on the same route keeps the draft; leaving the form drops it.
  const mountHash = useRef(window.location.hash);
  useEffect(
    () => () => {
      if (window.location.hash !== mountHash.current) drafts.delete(key);
    },
    [key],
  );

  // When the user returns to this tab, ask the server whether the configuration changed (an event, not a timer).
  const { api } = app;
  useEffect(() => {
    let active = true;
    const check = () => {
      if (document.visibilityState === 'hidden') return;
      void api.project().then(
        (p) => {
          if (active && p.revision !== base.revision) setExternalRevision(p.revision ?? '');
        },
        () => {},
      );
    };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      active = false;
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [api, base]);
  // The app itself loaded a newer revision (e.g. another form of this tab saved).
  useEffect(() => {
    if (app.project.revision !== base.revision) setExternalRevision(app.project.revision ?? '');
  }, [app.project.revision, base]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setOutcome(null);
    const clientErrors = clientCheck(draft);
    setErrors(clientErrors);
    if (Object.keys(clientErrors).length > 0) {
      setOutcome({ kind: 'invalid', fields: clientErrors, problems: [] });
      return;
    }
    setBusy(true);
    // The written draft is dropped before the app reloads (and remounts this screen) with the new revision.
    const result = await app.saveSite(site.id, draft, what, base.revision, () => drafts.delete(key));
    setBusy(false);
    if (result.kind === 'invalid') setErrors(result.fields);
    if (result.kind === 'saved') drafts.delete(key);
    else setOutcome(result);
  };

  /** Discards the draft and re-reads the settings from the file (the user's explicit choice). */
  const reread = async () => {
    drafts.delete(key);
    await app.reloadAll();
    // A newer revision remounts the screen (fresh draft from the file). Otherwise this screen already
    // has the current file: start again from it.
    if (!mounted.current) return;
    // Notices stay until the settings are read again, so "gone" means "re-read done".
    setOutcome(null);
    setErrors({});
    base.revision = latest.current.revision;
    setDraftState(structuredClone(latest.current.site.raw));
    setGeneration((g) => g + 1);
    setExternalRevision(null);
  };

  const { other } = splitFieldErrors(errors, '', ownPaths);
  return { draft, setDraft, errors, outcome, busy, submit, otherProblems: other, reload: () => void reread(), externalChange: externalRevision !== null, generation };
}
