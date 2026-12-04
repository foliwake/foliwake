// Frontend: one story of the site's code. «Live» says which
// commit and code run now; «Next release» appears only while new code is deployed or waits in preview;
// «Last deploy» is what the last push to main did and «Release policy» what a push does; «Branch
// previews» lists those the engine knows. shadcn/ui prototype (2026-11-12).
// Explanations live in the guide ("How code rollout works"); repository setup stays collapsed. Content
// preview status belongs to Pages: here one line at most, when the preview is on other code.
import { CircleAlert, RefreshCw } from 'lucide-react';
import { useCallback, useEffect } from 'react';

import { useApp } from '../app-context';
import type { SiteView } from '../api/types';
import { CheckResultView, ExternalChangeNotice, SaveRow, SiteSavedNotice } from '../components/save';
import { PageHeader } from '../components/page-header';
import { siteFieldErrors } from '../validation';
import { LastDeployCard, LiveCard, NextReleaseCard, ReleasePolicyCard, useCodeRollout } from './NewCode';
import { ProblemNotice, checkKey, useDisclosure } from './shared';
import { useSiteForm } from './useSiteForm';

import { TextField } from '@/components/fields';
import { ICON } from '@/components/icons';
import { TitleIcon } from '@/components/title-icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { disclosureClass, panelClass, sectionIntroClass } from '@/lib/classes';
import { formatTime } from '@/lib/format';
import { cn } from '@/lib/utils';

const GUIDE = 'https://docs.foliwake.org/guide/code-rollout';

function BranchPreviews({ rollout }: { rollout: ReturnType<typeof useCodeRollout> }) {
  const ready = rollout.view?.available ? rollout.view : null;
  const branches = ready?.branches ?? null;
  return (
    <Card aria-labelledby="branch-heading" data-testid="branch-previews">
      <CardHeader>
        <CardTitle>
          <h2 id="branch-heading" data-testid="branch-heading" className="flex items-center gap-2">
            <TitleIcon icon={ICON.code} className="text-process" />
            Branch previews
          </h2>
        </CardTitle>
        <CardDescription>Every pushed branch gets its own preview with its code; live never changes.</CardDescription>
      </CardHeader>
      <CardContent>
        {!branches ? (
          <p className="text-muted-foreground text-sm">Not read yet.</p>
        ) : !branches.available ? (
          <p className="text-muted-foreground text-sm" data-testid="branches-unavailable">
            Not read: {branches.reason}
          </p>
        ) : branches.items.length === 0 ? (
          <p className="text-muted-foreground text-sm" data-testid="branches-none">
            No branch previews yet.
          </p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {branches.items.map((b) => (
              <li key={b.branch} data-branch={b.branch} className="flex items-center justify-between gap-3 px-3 py-2.5">
                <div className="grid min-w-0">
                  <strong className="truncate font-mono text-sm">{b.branch}</strong>
                  <small className="text-muted-foreground text-xs">
                    {b.sourceRevision ? (
                      <span className="font-mono" title={b.sourceRevision}>
                        {b.sourceRevision.replace(/^git:/, '').slice(0, 7)}
                      </span>
                    ) : null}{' '}
                    · updated {formatTime(b.updatedAt)}
                  </small>
                </div>
                {b.url ? (
                  <Button asChild variant="outline" size="sm">
                    <a href={b.url} target="_blank" rel="noreferrer">
                      Open
                      <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
                    </a>
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

export function FrontendScreen({ site }: { site: SiteView }) {
  const app = useApp();
  const form = useSiteForm(site, 'Frontend settings', (p) => p.startsWith('code.'), (raw) => siteFieldErrors(raw, 'frontend'));
  const { draft, setDraft, errors } = form;
  const localOnly = draft.code.repository === null || draft.code.repository === undefined;
  const key = checkKey(site.id, 'repository');
  const [setupOpen, setSetupOpen] = useDisclosure(`frontend:setup:${site.id}`);
  const refreshStatus = useCallback(() => void app.loadStatus(site.id), [app, site.id]);
  const rollout = useCodeRollout(site.id, refreshStatus);
  // A save result, conflict or external change must stay visible: open the setup section.
  const formNeedsAttention = Boolean(form.outcome) || form.externalChange;
  useEffect(() => {
    if (formNeedsAttention && !setupOpen) setSetupOpen(true);
  }, [formNeedsAttention, setupOpen, setSetupOpen]);

  return (
    <>
      <PageHeader
        title="Frontend"
        description={
          <>
            Website code, separate from your content.{' '}
            <a className="text-primary underline-offset-4 hover:underline" href={GUIDE} target="_blank" rel="noreferrer" data-testid="rollout-guide">
              How code rollout works
            </a>
          </>
        }
        actions={
          <Button type="button" variant="outline" onClick={() => void rollout.reload()} disabled={Boolean(site.problem)}>
            <RefreshCw aria-hidden="true" />
            Reload
          </Button>
        }
      />
      <ProblemNotice site={site} />
      <SiteSavedNotice siteId={site.id} />
      {rollout.problem ? (
        <Alert variant="destructive" className="mb-4">
          <CircleAlert aria-hidden="true" />
          <AlertDescription>{rollout.problem}</AlertDescription>
        </Alert>
      ) : null}
      {rollout.operationsProblem ? (
        <Alert variant="warning" className="mb-4" data-testid="operations-problem">
          <AlertDescription>The progress of a code deploy could not be read: {rollout.operationsProblem}</AlertDescription>
        </Alert>
      ) : null}
      {site.problem ? null : (
        <div className="mb-4 grid gap-4">
          <LiveCard site={site} rollout={rollout} />
          <NextReleaseCard site={site} rollout={rollout} />
          <div className="grid gap-4 lg:grid-cols-2">
            <LastDeployCard site={site} rollout={rollout} />
            <ReleasePolicyCard site={site} />
          </div>
          <BranchPreviews rollout={rollout} />
        </div>
      )}

      <details className={cn(panelClass, disclosureClass)} data-testid="frontend-setup" open={setupOpen} onToggle={(e) => setSetupOpen(e.currentTarget.open)}>
        <summary>Repository and development setup</summary>
        <form className="grid gap-4" onSubmit={(e) => void form.submit(e)} noValidate aria-label="Frontend Git connection">
          {form.externalChange && form.outcome?.kind !== 'conflict' ? <ExternalChangeNotice onReread={form.reload} /> : null}
          <h2>Git connection</h2>
          <p className={sectionIntroClass}>The repository identifies your code. The local folder supplies its files.</p>
          <div className="flex items-start gap-2.5">
            <Checkbox
              id="local-only"
              className="mt-0.5"
              checked={localOnly}
              onChange={(e) => setDraft((d) => ({ ...d, code: { ...d.code, repository: e.target.checked ? null : (site.raw.code.repository ?? '') } }))}
            />
            <div className="grid gap-1">
              <label className="text-sm font-medium" htmlFor="local-only">
                Local-only repository
              </label>
              <small className="text-muted-foreground block text-xs">No remote identity is checked. Use for a checkout without an origin remote.</small>
            </div>
          </div>
          {!localOnly ? (
            <TextField
              label="Repository identity"
              name="code.repository"
              value={draft.code.repository ?? ''}
              onChange={(repository) => setDraft((d) => ({ ...d, code: { ...d.code, repository } }))}
              mono
              required
              error={errors['code.repository']}
              help="The URL the checkout’s origin must name, e.g. https://github.com/example/site-frontend. Checking never clones, fetches or pushes."
            />
          ) : null}
          <TextField
            label="Local code folder"
            name="code.root"
            value={draft.code.root}
            onChange={(root) => setDraft((d) => ({ ...d, code: { ...d.code, root } }))}
            mono
            required
            error={errors['code.root']}
            help={
              'Path on the Foliwake server or inside its container. A separate checkout or Git worktree is supported. ' +
              'Relative paths resolve against the configuration file.'
            }
          />
          {site.resolved.codeRoot ? (
            <p className="text-muted-foreground -mt-2 text-xs">
              Resolved: <code>{site.resolved.codeRoot}</code>
            </p>
          ) : null}
          <TextField
            label="Default branch"
            name="code.defaultBranch"
            value={draft.code.defaultBranch ?? ''}
            onChange={(defaultBranch) => setDraft((d) => ({ ...d, code: { ...d.code, defaultBranch } }))}
            mono
            error={errors['code.defaultBranch']}
            help="Changing the default does not prepare a release or promote code."
          />
          <SaveRow outcome={form.outcome} busy={form.busy} onReload={form.reload} otherProblems={form.otherProblems} />
        </form>
        <section className="grid gap-3 border-t pt-4">
          <h3>Repository check</h3>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p>Verify that the saved code folder is a checkout of the saved repository identity. Read-only: no Git command that writes.</p>
            </div>
            <button
              type="button"
              className={buttonVariants({ variant: 'outline' })}
              disabled={Boolean(site.problem) || app.checks[key]?.state === 'running'}
              onClick={() => void app.runCheck(key, () => app.api.checkRepository(site.id))}
            >
              <ICON.check aria-hidden="true" />
              Check repository
            </button>
          </div>
          <CheckResultView run={app.checks[key]} currentRevision={app.project.revision} testId="check-repository" />
        </section>
        <section className="grid gap-2 border-t pt-4">
          <h3>Local development</h3>
          <p className="text-muted-foreground">
            In the code folder, <code>foliwake dev --site {site.id}</code> serves your working files with live diagnostics (by default at
            http://127.0.0.1:3000). Prepared code versions are listed under Branch previews above.
          </p>
        </section>
      </details>
    </>
  );
}
