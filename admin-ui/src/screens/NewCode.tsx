// Frontend › the code rollout, shadcn/ui prototype with the
// UX review of 2026-11-12. «Live»: the commit and code live runs, how it got there, Roll back one step
// (confirmed, naming where it goes). «Next release»: deploying → held / ready → releasing: its commit,
// what it changes, why an automatic release was held, Release… (confirmed like Roll back). «Last
// deploy»: what the last push to main did. «Release policy»: how a push to main is released
// (codeRelease). A Release or Roll back started on this page shows its result once, here; an older run
// is never shown next to new waiting code.
import { CircleAlert, CirclePause, CircleCheck, Rocket, RotateCcw, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { useApp } from '../app-context';
import type { CodeRolloutReady, CodeRolloutView, SiteView } from '../api/types';
import { OperationRow } from '../components/operation-row';
import { DeployProgress } from '../components/deploy-progress';
import { TraceLink } from '../components/trace-link';
import { activeDeploy, useCoreOperations } from '../core-operations';
import { commitUrl, fullSha, shortSha } from '@/lib/commit';
import { formatTime } from '@/lib/format';
import { CodeReleaseForm } from './code-release';

import { ICON } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { TitleIcon } from '@/components/title-icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const POLL_MS = 1500;
const shortCode = (id: string | null | undefined) => (id ? `${id.slice(0, 11)}…` : 'unknown');
const commitLinkClass = 'text-primary underline-offset-4 hover:underline';

/** A commit link for a GitHub/GitLab-style https repository; plain text otherwise. */
function Commit({ revision, repository }: { revision: string | null | undefined; repository: string | null | undefined }) {
  const full = fullSha(revision);
  if (!full) return <span className="text-muted-foreground">unknown commit</span>;
  const href = commitUrl(revision, repository);
  const label = <span className="font-mono">{full.slice(0, 7)}</span>;
  return href ? (
    <a className={commitLinkClass} href={href} target="_blank" rel="noreferrer" title={full}>
      {label}
    </a>
  ) : (
    <span title={full}>{label}</span>
  );
}

const HOW: Record<string, string> = {
  site_migration: 'released with every page',
  content_publish: 'code unchanged since; pages published later',
  unpublish: 'code unchanged since; pages unpublished later',
  rollback_full: 'rolled back',
  rollback_code: 'code rolled back',
  code_release: 'code switched without a rebuild',
  init: 'site created',
};

type Run = NonNullable<CodeRolloutReady['run']>;

export function useCodeRollout(siteId: string, onChanged: () => void) {
  const app = useApp();
  const [view, setView] = useState<CodeRolloutView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The run this page started: its result is shown only while live and the waiting release are what
  // they were when it finished (`seen`); an explicit Refresh, a reload, or any later change (another
  // deploy, another tab's release) ends it, so an old result never stands beside new state.
  const [mine, setMine] = useState<{ startedAt: string; seen: string | null } | null>(null);
  const load = useCallback(async () => {
    try {
      setView(await app.api.codeRollout(siteId));
      setProblem(null);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  }, [app.api, siteId]);
  useEffect(() => {
    void load();
  }, [load]);
  const running = Boolean(view?.run && !view.run.finishedAt);
  // «Deploying»: the site's running `code deploy` as core records it (its steps and stage), or a page
  // rebuild against new code that the rollout view reports running (`lastAttempt`). The rebuild's
  // commit is named only without a deploy operation: nothing links a `lastAttempt` to the operation,
  // which may still be preparing code while `lastAttempt` describes an earlier rebuild.
  const operations = useCoreOperations(siteId);
  const deployOperation = activeDeploy(operations.operations);
  const ready = view?.available ? view : null;
  const rebuilding = ready && !ready.pending && ready.lastAttempt?.state === 'running' ? ready.lastAttempt : null;
  const deploying = deployOperation || rebuilding ? { operation: deployOperation, attempt: deployOperation ? null : rebuilding } : null;
  // Read again while a Release / Roll back of this page runs, and while code is being deployed: the
  // «Deploying» card must turn into the next state (or go) when the deploy ends.
  const following = running || deploying !== null;
  const deployId = deployOperation?.id ?? null;
  const lastDeployId = useRef(deployId);
  useEffect(() => {
    // The deploy just ended: what it left (held, ready) is read once more.
    if (lastDeployId.current && !deployId) void load().then(onChanged);
    lastDeployId.current = deployId;
  }, [deployId, load, onChanged]);
  useEffect(() => {
    if (!following) return undefined;
    const timer = setTimeout(() => void load().then(onChanged), POLL_MS);
    return () => clearTimeout(timer);
  }, [following, view, load, onChanged]);
  const state = view?.available ? `${view.live?.siteRelease ?? ''}|${view.pending?.previewRelease ?? ''}` : null;
  useEffect(() => {
    if (!mine || !view?.run || view.run.startedAt !== mine.startedAt || !view.run.finishedAt) return;
    if (mine.seen === null) setMine({ ...mine, seen: state });
    else if (state !== mine.seen) setMine(null);
  }, [mine, view, state]);
  const act = async (start: () => Promise<Run | null | undefined>) => {
    try {
      const run = await start();
      if (run?.startedAt) setMine({ startedAt: run.startedAt, seen: null });
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
    await load();
  };
  // Reload reads the operations too: a deploy started since (by the CLI) shows its progress, and a
  // failed read of them gets another try.
  const reloadOperations = operations.reload;
  const refresh = useCallback(async () => {
    setMine((current) => (current && view?.run?.startedAt === current.startedAt && !view.run.finishedAt ? current : null));
    await Promise.all([load(), reloadOperations()]);
  }, [load, reloadOperations, view]);
  const shown = mine && view?.run && view.run.startedAt === mine.startedAt && (mine.seen === null || mine.seen === state) ? view.run : null;
  return { view, problem, operationsProblem: operations.error, running, deploying, run: shown, act, reload: refresh };
}

/** A Release or Roll back this page started, as an OperationRow (its result once, then it goes). */
function RunLine({ run }: { run: Run }) {
  const what = run.kind === 'release' ? 'Release' : 'Roll back';
  const common = { kind: run.kind, title: what } as const;
  if (!run.finishedAt) return <OperationRow {...common} state="running" testId="rollout-running" summary={<p>{what} running since {formatTime(run.startedAt)}…</p>} />;
  if (run.error) return <OperationRow {...common} state="failed" testId="rollout-result" summary={<p>{what} failed: {run.error.message}</p>} />;
  const result = run.result;
  if (!result) return null;
  const ok = ['done', 'committed', 'invalidation_pending', 'noop'].includes(result.state);
  if (!ok) return <OperationRow {...common} state="failed" testId="rollout-result" summary={<p>{what} refused: {result.message ?? result.state}</p>} />;
  return (
    <OperationRow
      {...common}
      state="succeeded"
      testId="rollout-result"
      summary={
        <p>
          {run.kind === 'release' ? 'Released.' : 'Rolled back.'}
          {result.delivery?.state === 'pending' ? ' The cache update is still running; visitors may see the previous version for a moment.' : ''}
        </p>
      }
    />
  );
}

function Facts({ children }: { children: ReactNode }) {
  return <dl className="grid text-sm">{children}</dl>;
}

function Fact({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div className="grid gap-1 border-b py-2 last:border-0 sm:grid-cols-[8rem_minmax(0,1fr)]">
      <dt className="text-muted-foreground">{label}</dt>
      <dd data-testid={testId} className="min-w-0 break-words">
        {children}
      </dd>
    </div>
  );
}

interface ConfirmProps {
  title: string;
  testId: string;
  confirmTestId: string;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}

/** A confirmation dialog: Cancel has the focus; the action closes the dialog, then runs. */
function Confirm({ title, testId, confirmTestId, confirmLabel, onConfirm, onClose, children }: ConfirmProps) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-testid={testId}
        initialFocus="[data-cancel]"
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="text-sm">{children}</div>
        <DialogFooter>
          <Button type="button" variant="outline" data-cancel onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            data-testid={confirmTestId}
            onClick={() => {
              onClose();
              onConfirm();
            }}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function LiveCard({ site, rollout }: { site: SiteView; rollout: ReturnType<typeof useCodeRollout> }) {
  const { api } = useApp();
  const { view, run, running, act } = rollout;
  const [confirm, setConfirm] = useState(false);
  const ready = view?.available ? view : null;
  const live = ready?.live ?? null;
  const back = ready?.rollbackTarget ?? null;
  const repository = site.raw.code.repository;
  const autoReleased = ready?.lastDeploy?.result === 'released' && ready.lastDeploy.siteRelease === live?.siteRelease;
  return (
    <Card aria-labelledby="live-title" data-testid="live-card">
      <CardHeader>
        <CardTitle>
          <h2 id="live-title" className="flex items-center gap-2">
            <TitleIcon icon={ICON.live} />
            Live
          </h2>
        </CardTitle>
        <CardDescription>The code visitors get now.</CardDescription>
        {ready ? (
          <CardAction>
            <Badge variant="neutral">{ready.mode === 'manual' ? 'Release by hand' : 'Automatic release'}</Badge>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="grid gap-3">
        {run ? <RunLine run={run} /> : null}
        {view && !view.available ? <p className="text-muted-foreground text-sm" data-testid="live-unavailable">Not read: {view.reason}</p> : null}
        {ready && !live ? <p className="text-muted-foreground text-sm">Nothing is live yet.</p> : null}
        {live ? (
          <Facts>
            <Fact label="Commit" testId="live-commit">
              <Commit revision={live.sourceRevision} repository={repository} />
            </Fact>
            <Fact label="Code release">
              <span className="font-mono" title={live.codeRelease}>
                {shortCode(live.codeRelease)}
              </span>
            </Fact>
            <Fact label="Since" testId="live-since">
              {formatTime(live.committedAt)}
              {autoReleased ? ' · released automatically after a push' : live.kind && HOW[live.kind] ? ` · ${HOW[live.kind]}` : ''}
            </Fact>
          </Facts>
        ) : null}
        {ready?.previewOnOtherCode ? (
          <p className="text-muted-foreground text-xs" data-testid="preview-other-code">
            The content preview was prepared with other code; update it on{' '}
            <a className="text-primary underline-offset-4 hover:underline" href={`#/sites/${site.id}/pages`}>
              Pages
            </a>{' '}
            before publishing.
          </p>
        ) : null}
        {live && back ? (
          <Button type="button" variant="outline" className="w-fit" disabled={running} data-testid="rollback" onClick={() => setConfirm(true)}>
            <RotateCcw aria-hidden="true" /> Roll back one step
          </Button>
        ) : null}
        {live && ready?.liveIsRollback ? (
          <p className="text-muted-foreground text-xs" data-testid="live-is-rollback">
            Live is a rollback; to go elsewhere name a release with <span className="font-mono">release rollback</span>.
          </p>
        ) : null}
      </CardContent>
      {confirm && live && back ? (
        <Confirm
          title="Roll back one step?"
          testId="rollback-dialog"
          confirmTestId="rollback-confirm"
          confirmLabel="Roll back"
          onClose={() => setConfirm(false)}
          onConfirm={() => void act(() => api.rollBack(site.id, back.siteRelease, live.siteRelease))}
        >
          <p>
            Live goes back to the release before: commit <Commit revision={back.sourceRevision} repository={repository} />, code <span className="font-mono">{shortCode(back.codeRelease)}</span>
            {back.createdAt ? `, from ${formatTime(back.createdAt)}` : ''}. Code and pages return as they were then.
          </p>
        </Confirm>
      ) : null}
    </Card>
  );
}

// Why an automatic release was held, in one sentence: the failed checks, or the refusal of the release.
const HELD: Record<string, string> = {
  PUBLISH_SUPERSEDED: 'this push is older than the code live runs.',
  PUBLISH_LIVE_CHANGED: 'live changed while the pages were rebuilt.',
  PUBLISH_PREVIEW_CHANGED: 'the preview changed while the pages were rebuilt.',
  ROLE_FORBIDS: 'the deploy may not release code.',
};
function heldWhy(deploy: NonNullable<CodeRolloutReady['lastDeploy']>): string {
  const failed = deploy.gates.filter((g) => !g.ok).map((g) => g.detail);
  if (failed.length > 0) return failed.join(' ');
  const known = deploy.code ? HELD[deploy.code] : undefined;
  if (known) return known;
  return (deploy.reason ?? 'a check did not pass.').replace(/\s*The new code waits in preview; live is unchanged\.?$/, '');
}

const RELEASE_POLICY_ID = 'release-policy';

/** Brings the Release policy card into view and focus without touching the route (location.hash). */
function showReleasePolicy() {
  const card = document.getElementById(RELEASE_POLICY_ID);
  card?.scrollIntoView({ block: 'center' });
  card?.focus({ preventScroll: true });
}

type NextState = 'deploying' | 'held' | 'ready' | 'releasing';
/** `icon: null`: the step runs (the Spinner). */
const NEXT_BADGE: Record<NextState, { label: string; variant: 'info' | 'warning' | 'good'; icon: LucideIcon | null }> = {
  deploying: { label: 'Deploying', variant: 'info', icon: null },
  held: { label: 'Held', variant: 'warning', icon: CirclePause },
  ready: { label: 'Ready to release', variant: 'good', icon: CircleCheck },
  releasing: { label: 'Releasing', variant: 'info', icon: null },
};

export function NextReleaseCard({ site, rollout }: { site: SiteView; rollout: ReturnType<typeof useCodeRollout> }) {
  const { api } = useApp();
  const { view, running, deploying, act } = rollout;
  const [confirm, setConfirm] = useState(false);
  const ready = view?.available ? view : null;
  const pending = ready?.pending ?? null;
  if (!ready || (!pending && !deploying)) return null;
  const summary = ready.pages;
  const live = ready.live;
  const reviewed = Boolean(pending && live && summary && summary.previewRelease === pending.previewRelease && summary.liveRelease === live.siteRelease);
  const deploy = ready.lastDeploy ?? null;
  const held = pending && deploy && deploy.mode === 'auto' && deploy.result === 'prepared' && deploy.codeRelease === pending.codeRelease ? deploy : null;
  const state: NextState = deploying ? 'deploying' : running && ready.run?.kind === 'release' ? 'releasing' : held ? 'held' : 'ready';
  const badge = NEXT_BADGE[state];
  return (
    <Card aria-labelledby="next-title" data-testid="next-release" data-next-state={state}>
      <CardHeader>
        <CardTitle>
          <h2 id="next-title" className="flex items-center gap-2">
            <TitleIcon icon={ICON.release} />
            Next release
          </h2>
        </CardTitle>
        <CardDescription>New code waiting in preview; live is unchanged until it is released.</CardDescription>
        <CardAction>
          <Badge variant={badge.variant}>
            {badge.icon ? <badge.icon aria-hidden="true" /> : <Spinner />}
            {badge.label}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="grid gap-3">
        {deploying ? (
          <OperationRow
            kind="deploy"
            state="running"
            title={`Deploying ${shortSha(deploying.attempt?.sourceRevision) ?? 'new code'}`}
            testId="next-deploying"
            trace={<TraceLink trace={deploying.operation?.trace} />}
            lead={deploying.operation ? <DeployProgress operation={deploying.operation} /> : null}
            summary={
              <p className="text-muted-foreground text-xs">
                {deploying.operation ? 'Live is unchanged until the new code is released.' : 'Rebuilding every page against the new code. Live is unchanged.'}
              </p>
            }
          />
        ) : null}
        {held ? (
          <Alert variant="warning" data-testid="next-held">
            <AlertDescription>
              <p>
                Not released automatically: {heldWhy(held)}{' '}
                {/* Not a #fragment link: the hash is the dashboard's route. Scrolls to the card and focuses it. */}
                <button
                  type="button"
                  className="text-primary cursor-pointer underline-offset-4 hover:underline"
                  data-testid="to-release-policy"
                  onClick={showReleasePolicy}
                >
                  Release policy
                </button>
              </p>
            </AlertDescription>
          </Alert>
        ) : null}
        {pending ? (
          <Facts>
            <Fact label="Commit" testId="next-commit">
              <Commit revision={pending.sourceRevision} repository={site.raw.code.repository} /> · prepared {formatTime(pending.preparedAt)}
            </Fact>
            {summary ? (
              <Fact label="Changes" testId="new-code-scope">
                The new code applies to {summary.total === 1 ? 'the 1 page' : `all ${summary.total} pages`}; page text: {summary.changedSinceLive.length} changed since live.
                {summary.newOnSite.length ? ` New on the site: ${summary.newOnSite.join(', ')}.` : ''}
                {summary.leaving.length ? ` Leaving: ${summary.leaving.join(', ')}.` : ''}
              </Fact>
            ) : null}
            {summary?.withProblems.length ? (
              <Fact label="Problems" testId="next-problems">
                {summary.withProblems.map((p) => `${p.page} (${p.problems.join(', ')})`).join('; ')}: fix them before releasing.
              </Fact>
            ) : null}
          </Facts>
        ) : null}
        {pending && !reviewed ? (
          <p className="text-muted-foreground text-xs" data-testid="next-no-summary">
            What this release changes could not be read; reload to release.
          </p>
        ) : null}
        {pending ? (
          <Button type="button" className="w-fit" disabled={running || !reviewed || Boolean(summary?.withProblems.length)} data-testid="release" onClick={() => setConfirm(true)}>
            <Rocket aria-hidden="true" /> Release…
          </Button>
        ) : null}
      </CardContent>
      {confirm && pending ? (
        <Confirm
          title="Release the new code?"
          testId="release-dialog"
          confirmTestId="release-confirm"
          confirmLabel="Release"
          onClose={() => setConfirm(false)}
          onConfirm={() => void act(() => api.releaseCode(site.id, { preview: pending.previewRelease, code: pending.codeRelease, live: summary?.liveRelease ?? '' }))}
        >
          <p>
            Live switches to commit <Commit revision={pending.sourceRevision} repository={site.raw.code.repository} />, code <span className="font-mono">{shortCode(pending.codeRelease)}</span>, with
            every page as rebuilt in the preview. Roll back one step returns to the current code.
          </p>
        </Confirm>
      ) : null}
    </Card>
  );
}

/** What the last push to main did (`code deploy`), and a rebuild that did not finish. */
export function LastDeployCard({ site, rollout }: { site: SiteView; rollout: ReturnType<typeof useCodeRollout> }) {
  const ready = rollout.view?.available ? rollout.view : null;
  const deploy = ready?.lastDeploy ?? null;
  const attempt = ready?.lastAttempt ?? null;
  const failedRebuild = attempt && !['done', 'committed', 'running'].includes(attempt.state) && (!deploy || attempt.at > deploy.at) ? attempt : null;
  const RESULT = { released: 'released', prepared: deploy?.mode === 'manual' ? 'waiting for Release' : 'held', failed: 'failed' } as const;
  return (
    <Card aria-labelledby="last-deploy-title" data-testid="automation">
      <CardHeader>
        <CardTitle>
          <h2 id="last-deploy-title" className="flex items-center gap-2">
            <TitleIcon icon={ICON.deploy} />
            Last deploy
          </h2>
        </CardTitle>
        <CardDescription>The last push to main deployed on this server.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2">
        <p className="text-sm" data-testid="automation-last">
          {deploy ? (
            <>
              Last push: <Commit revision={deploy.revision} repository={site.raw.code.repository} /> {RESULT[deploy.result]} {formatTime(deploy.at)}
              {deploy.result === 'prepared' && deploy.codeRelease && deploy.codeRelease === ready?.live?.codeRelease ? `, then released by hand ${formatTime(ready.live.committedAt)}` : ''}
              {deploy.result === 'failed' && deploy.reason ? `: ${deploy.reason}` : ''}
            </>
          ) : (
            <span className="text-muted-foreground">No push to main was deployed on this server yet.</span>
          )}
        </p>
        {failedRebuild ? (
          <Alert variant="destructive" data-testid="automation-rebuild-failed">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>
              <p>
                The last rebuild did not finish ({formatTime(failedRebuild.at)}): {failedRebuild.message ?? failedRebuild.state}. Live is unchanged.
              </p>
            </AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** How a push to main reaches live (site setting `codeRelease`). */
export function ReleasePolicyCard({ site }: { site: SiteView }) {
  return (
    <Card
      aria-labelledby="release-policy-title"
      id={RELEASE_POLICY_ID}
      tabIndex={-1}
      className="outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <CardHeader>
        <CardTitle>
          <h2 id="release-policy-title" className="flex items-center gap-2">
            <TitleIcon icon={ICON.other} />
            Release policy
          </h2>
        </CardTitle>
        <CardDescription>What happens when new code is pushed to main.</CardDescription>
      </CardHeader>
      <CardContent>
        <CodeReleaseForm site={site} />
      </CardContent>
    </Card>
  );
}
