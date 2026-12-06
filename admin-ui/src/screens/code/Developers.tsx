// Code › Developers: one folded section for the repository connection (and its read-only check), the
// branch previews the engine knows, and local development. A save result or an outside change opens it.
import { useEffect } from 'react';

import { useApp } from '../../app-context';
import type { SiteView } from '../../api/types';
import { CheckResultView, ExternalChangeNotice, SaveRow } from '../../components/save';
import { InlineSaved } from '../../components/inline-saved';
import { siteFieldErrors } from '../../validation';
import { checkKey, useDisclosure } from '../shared';
import { useSiteForm } from '../useSiteForm';
import { BranchPreviews } from './BranchPreviews';
import type { CodeRollout } from './use-code-rollout';

import { TextField } from '@/components/fields';
import { ICON } from '@/components/icons';
import { buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';

type SiteForm = ReturnType<typeof useSiteForm>;

function LocalOnly({ site, form }: { site: SiteView; form: SiteForm }) {
  const localOnly = form.draft.code.repository === null || form.draft.code.repository === undefined;
  const toggle = (checked: boolean) =>
    form.setDraft((d) => ({
      ...d,
      code: { ...d.code, repository: checked ? null : (site.raw.code.repository ?? '') },
    }));
  return (
    <div className="flex items-start gap-2.5">
      <Checkbox id="local-only" className="mt-0.5" checked={localOnly} onChange={(e) => toggle(e.target.checked)} />
      <label className="grid gap-0.5" htmlFor="local-only">
        <span className="text-sm font-medium">Local-only repository</span>
        <small className="text-muted-foreground text-xs">For a checkout without an origin remote.</small>
      </label>
    </div>
  );
}

function RepositoryForm({ site, form }: { site: SiteView; form: SiteForm }) {
  const { draft, setDraft, errors } = form;
  const localOnly = draft.code.repository === null || draft.code.repository === undefined;
  const setCode = (patch: Partial<SiteView['raw']['code']>) =>
    setDraft((d) => ({ ...d, code: { ...d.code, ...patch } }));
  return (
    <form className="grid gap-4" onSubmit={(e) => void form.submit(e)} noValidate aria-label="Repository">
      {form.externalChange && form.outcome?.kind !== 'conflict' ? (
        <ExternalChangeNotice onReread={form.reload} />
      ) : null}
      <h3>Repository</h3>
      <LocalOnly site={site} form={form} />
      {!localOnly ? (
        <TextField
          label="Repository identity"
          name="code.repository"
          value={draft.code.repository ?? ''}
          onChange={(repository) => setCode({ repository })}
          mono
          required
          error={errors['code.repository']}
          help="The URL the checkout’s origin must name. Checking never clones, fetches or pushes."
        />
      ) : null}
      <TextField
        label="Local code folder"
        name="code.root"
        value={draft.code.root}
        onChange={(root) => setCode({ root })}
        mono
        required
        error={errors['code.root']}
        help={
          site.resolved.codeRoot
            ? `Resolved: ${site.resolved.codeRoot}`
            : 'A path on the server; relative to the configuration file.'
        }
      />
      <TextField
        label="Default branch"
        name="code.defaultBranch"
        value={draft.code.defaultBranch ?? ''}
        onChange={(defaultBranch) => setCode({ defaultBranch })}
        mono
        error={errors['code.defaultBranch']}
        help="Changing it does not release anything."
      />
      <SaveRow
        outcome={form.outcome}
        busy={form.busy}
        onReload={form.reload}
        otherProblems={form.otherProblems}
        label="Save repository"
        compact
        aside={<InlineSaved siteId={site.id} what="Frontend settings" />}
      />
    </form>
  );
}

function RepositoryCheck({ site }: { site: SiteView }) {
  const app = useApp();
  const key = checkKey(site.id, 'repository');
  const running = app.checks[key]?.state === 'running';
  return (
    <section className="grid gap-3 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted-foreground">
          Checks that the code folder is a checkout of that repository. Read-only.
        </p>
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          disabled={Boolean(site.problem) || running}
          onClick={() => void app.runCheck(key, () => app.api.checkRepository(site.id))}
        >
          <ICON.check aria-hidden="true" />
          Check repository
        </button>
      </div>
      <CheckResultView run={app.checks[key]} currentRevision={app.project.revision} testId="check-repository" />
    </section>
  );
}

export function Developers({ site, rollout }: { site: SiteView; rollout: CodeRollout }) {
  const form = useSiteForm(
    site,
    'Frontend settings',
    (p) => p.startsWith('code.'),
    (raw) => siteFieldErrors(raw, 'frontend'),
  );
  const [open, setOpen] = useDisclosure(`frontend:setup:${site.id}`);
  // A save result, conflict or external change must stay visible: open the section.
  const needsAttention = Boolean(form.outcome) || form.externalChange;
  useEffect(() => {
    if (needsAttention && !open) setOpen(true);
  }, [needsAttention, open, setOpen]);
  return (
    <details
      className="bg-card rounded-xl border [&>summary]:cursor-pointer"
      data-testid="frontend-setup"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="text-primary flex min-h-13 items-center px-5 text-base font-semibold">Developers</summary>
      <div className="grid gap-5 px-5 pb-5">
        <RepositoryForm site={site} form={form} />
        <RepositoryCheck site={site} />
        <BranchPreviews rollout={rollout} />
        <section className="grid gap-1 border-t pt-4">
          <h3>Work locally</h3>
          <p className="text-muted-foreground">
            In the code folder, <code>foliwake dev --site {site.id}</code> serves your working files with live
            diagnostics.
          </p>
        </section>
      </div>
    </details>
  );
}
