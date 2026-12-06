// The first station of the code strip: the next release. New code waiting in preview is a proof with
// cyan crop marks and the vermilion "Waiting for you" line; a deploy in progress shows its steps; with
// nothing waiting, the figure is "0 waiting" and the last push says what it did.
import type { CodeRolloutReady, SiteView } from '../../api/types';
import { DeployProgress } from '../../components/deploy-progress';
import { OperationRow } from '../../components/operation-row';
import { TraceLink } from '../../components/trace-link';
import { shortSha } from '@/lib/commit';
import { linkClass, textButtonClass } from '@/lib/classes';
import { ICON } from '@/components/icons';

import { Commit, Details, Figure, RegisterLine, Slip } from './code-parts';
import { stepFigure, when } from '@/lib/time';
import { heldWhy, heldDeploy, pageScope } from './next-release';
import type { CodeRollout } from './use-code-rollout';

type Ready = CodeRolloutReady;

/** Brings the Release policy into view and focus without touching the route (location.hash). */
function showReleasePolicy() {
  const policy = document.getElementById('release-policy');
  policy?.scrollIntoView({ block: 'center' });
  policy?.focus({ preventScroll: true });
}

const stationClass = 'code-station flex min-w-0 flex-col gap-2';

function StationTitle() {
  return <h2 className="text-muted-foreground text-[0.8125rem] font-semibold">Next release</h2>;
}

/** What the last push to main did, in one line, and a rebuild that did not finish. */
function LastPush({ site, ready }: { site: SiteView; ready: Ready }) {
  const deploy = ready.lastDeploy ?? null;
  const result = {
    released: 'released',
    prepared: deploy?.mode === 'manual' ? 'waiting for Release' : 'held',
    failed: 'failed',
  } as const;
  const repository = site.raw.code.repository;
  const byHand = deploy?.result === 'prepared' && deploy.codeRelease && deploy.codeRelease === ready.live?.codeRelease;
  return (
    <p className="text-muted-foreground" data-testid="automation-last">
      {deploy ? (
        <>
          Last push: <Commit revision={deploy.revision} repository={repository} />{' '}
          {`${result[deploy.result]} ${when(deploy.at)}`}
          {byHand && ready.live ? `, then released by hand ${when(ready.live.committedAt)}` : ''}
          {deploy.result === 'failed' && deploy.reason ? `: ${deploy.reason}` : ''}.
        </>
      ) : (
        'No push to main was deployed on this server yet.'
      )}
    </p>
  );
}

function FailedRebuild({ ready }: { ready: Ready }) {
  const deploy = ready.lastDeploy ?? null;
  const attempt = ready.lastAttempt ?? null;
  const finished = attempt && ['done', 'committed', 'running'].includes(attempt.state);
  if (!attempt || finished || (deploy && attempt.at <= deploy.at)) return null;
  return (
    <p role="alert" className="text-destructive" data-testid="automation-rebuild-failed">
      The last rebuild did not finish ({when(attempt.at)}): {attempt.message ?? attempt.state}. Live is unchanged.
    </p>
  );
}

function Empty({ site, ready }: { site: SiteView; ready: Ready }) {
  return (
    <div className={stationClass}>
      <RegisterLine tone="quiet" state="none" />
      <StationTitle />
      <Figure value={{ figure: '0', unit: 'waiting' }} zero />
      <p className="text-muted-foreground">The next push to {site.raw.code.defaultBranch || 'main'} appears here.</p>
      <LastPush site={site} ready={ready} />
      <FailedRebuild ready={ready} />
    </div>
  );
}

function Deploying({ rollout }: { rollout: CodeRollout }) {
  const deploying = rollout.deploying!;
  const operation = deploying.operation;
  const what = shortSha(deploying.attempt?.sourceRevision) ?? 'new code';
  return (
    <div className={stationClass} data-testid="next-release" data-next-state="deploying">
      <RegisterLine tone="code" state="waiting" label="Building" />
      <StationTitle />
      <OperationRow
        kind="deploy"
        state="running"
        title={`Deploying ${what}`}
        testId="next-deploying"
        trace={<TraceLink trace={operation?.trace} />}
        lead={operation ? <DeployProgress operation={operation} /> : null}
        summary={
          <p className="text-muted-foreground text-xs">
            {operation
              ? 'Live is unchanged until the new code is released.'
              : 'Rebuilding every page with the new code. Live is unchanged.'}
          </p>
        }
      />
    </div>
  );
}

function Waiting({ site, ready, releasing }: { site: SiteView; ready: Ready; releasing: boolean }) {
  const pending = ready.pending!;
  const held = heldDeploy(ready);
  const figure = stepFigure(pending.preparedAt, 'prepared');
  const previewUrl = site.addresses?.previewUrl ?? null;
  const problems = ready.pages?.withProblems ?? [];
  return (
    <div
      className={stationClass}
      data-testid="next-release"
      data-next-state={releasing ? 'releasing' : held ? 'held' : 'ready'}
    >
      <RegisterLine tone="code" state="waiting" label={releasing ? 'Releasing' : 'Waiting for you'} />
      <StationTitle />
      {figure ? <Figure value={figure} /> : null}
      <Slip kind="proof" title={`Pushed to ${site.raw.code.defaultBranch || 'main'}`}>
        <span data-testid="next-commit">
          <Commit revision={pending.sourceRevision} repository={site.raw.code.repository} />
        </span>
      </Slip>
      {held ? (
        <p className="text-muted-foreground" data-testid="next-held">
          <strong className="text-foreground font-semibold">Not released automatically:</strong> {heldWhy(held)}{' '}
          {/* Not a #fragment link: the hash is the dashboard's route. Scrolls to the policy and focuses it. */}
          <button type="button" className={textButtonClass} data-testid="to-release-policy" onClick={showReleasePolicy}>
            Release policy
          </button>
        </p>
      ) : null}
      {ready.pages ? (
        <p className="text-muted-foreground" data-testid="new-code-scope">
          {pageScope(ready.pages)}
        </p>
      ) : (
        <p className="text-muted-foreground" data-testid="next-no-summary">
          What this release changes could not be read; reload the page to release it.
        </p>
      )}
      {problems.length ? (
        <p role="alert" className="text-destructive" data-testid="next-problems">
          Fix before releasing: {problems.map((p) => `${p.page} (${p.problems.join(', ')})`).join('; ')}.
        </p>
      ) : null}
      {previewUrl ? (
        <p>
          <a
            className={`${linkClass} inline-flex min-h-6 items-center gap-1`}
            href={`${previewUrl}/`}
            target="_blank"
            rel="noreferrer"
          >
            Open preview
            <ICON.external className="size-3.5" aria-hidden="true" />
          </a>
        </p>
      ) : null}
      <Details>
        <dt>Code release</dt>
        <dd className="font-mono">{pending.codeRelease}</dd>
        <dt>Preview</dt>
        <dd className="font-mono">{pending.previewRelease}</dd>
        <dt>Commit</dt>
        <dd className="font-mono">{pending.sourceRevision ?? 'unknown'}</dd>
      </Details>
    </div>
  );
}

export function NextStation({ site, rollout }: { site: SiteView; rollout: CodeRollout }) {
  const ready = rollout.view?.available ? rollout.view : null;
  if (!ready) return <div className={stationClass} />;
  if (rollout.deploying) return <Deploying rollout={rollout} />;
  if (!ready.pending) return <Empty site={site} ready={ready} />;
  const releasing = rollout.running && ready.run?.kind === 'release';
  return <Waiting site={site} ready={ready} releasing={releasing} />;
}
