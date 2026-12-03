// Overview: the site at a glance — the path of an edit, the code, running
// work, what needs attention, quick ways to act, and "How this site works". The path is the very strip
// of Pages: the same component, the same self-refresh hook
// (path/use-site-path.ts), no Reload. Its one action, «Take into preview», is the strip's own step
// action (the same button and rules as on Pages); publishing stays on Pages and releasing code on
// Frontend, which Overview only links to, so no rule is duplicated here.
// PROTOTYPE: composed from the existing reads (release view, pending edits, code rollout, this
// admin's jobs); a "needs attention" list from core_operations and per-role views are not there yet.
import { ArrowRight, CircleAlert, CircleCheck, FileText, GitBranch, Rocket } from 'lucide-react';
import { useCallback, useState } from 'react';

import type { CodeRolloutView, ReleaseView, SiteView } from '../api/types';
import { useApp } from '../app-context';
import { JobRow } from '../components/job-row';
import { PageHeader } from '../components/page-header';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { siteHash } from '../routes';
import { CodeCard } from './overview-code';
import { LinkNote } from './path/LinkNote';
import { PathStrip } from './path/PathStrip';
import { sourceLabel } from './path/path-state';
import { ReadError } from './path/ReadError';
import { TakeOutcome } from './path/TakeOutcome';
import { useSitePath } from './path/use-site-path';
import { SiteDiagram } from './SiteDiagram';

import { shortSha } from '@/lib/commit';

type ReleaseReady = Extract<ReleaseView, { available: true }>;
type RolloutReady = Extract<CodeRolloutView, { available: true }>;

/** What this site needs from someone, each with the screen that deals with it. */
type AttentionItem = { text: string; href: string };

function attentionItems(site: SiteView, view: ReleaseReady | null, code: RolloutReady | null): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (site.binding.status === 'unbound') {
    items.push({ text: 'This site has no publication storage yet.', href: siteHash(site.id, 'pages') });
  }
  for (const source of site.sources.filter((s) => s.stale)) {
    const text = `The latest update of “${source.displayName}” failed.`;
    items.push({ text, href: siteHash(site.id, 'sources', source.id) });
  }
  const attempt = view?.lastAttempt ?? null;
  if (attempt && (attempt.outcome === 'failed' || attempt.outcome === 'cancelled')) {
    items.push({ text: `The last preview update failed: ${attempt.message}`, href: siteHash(site.id, 'pages') });
  }
  if (code?.pending) {
    const commit = shortSha(code.pending.sourceRevision) ?? 'unknown commit';
    items.push({ text: `New code (${commit}) waits for its release.`, href: siteHash(site.id, 'frontend') });
  }
  if (view?.live?.delivery?.state === 'pending') {
    items.push({ text: 'A cache update of live is still pending.', href: siteHash(site.id, 'pages') });
  }
  return items;
}

const failedRead = (e: unknown) => (e instanceof Error ? e.message : 'the request failed');

/** The code rollout, read again whenever the path's release view is (use-site-path.ts onReread). */
function useRollout(site: SiteView) {
  const { api } = useApp();
  const [rollout, setRollout] = useState<CodeRolloutView | null>(null);
  const load = useCallback(() => {
    if (site.problem) return;
    api.codeRollout(site.id).then(setRollout, (e: unknown) => {
      setRollout({ available: false, code: 'READ_FAILED', reason: failedRead(e), run: null });
    });
  }, [api, site.id, site.problem]);
  return { rollout, load };
}

/** The release view as "How this site works" shows it: a failed first read is an unavailable state. */
function diagramRelease(release: ReleaseView | null, loadError: string | null): ReleaseView | null {
  if (release || loadError === null) return release;
  return { available: false, reason: loadError, selections: {} };
}

interface AttentionProps {
  site: SiteView;
  items: AttentionItem[];
  readProblems: string[];
  reading: boolean;
  /** Every read answered (none pending, none failed): only then can nothing need attention. */
  answered: boolean;
}

function NeedsAttention({ site, items, readProblems, reading, answered }: AttentionProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Needs attention</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-2">
        {site.problem ? (
          <p className="text-destructive text-sm" data-testid="overview-site-problem">
            This site’s configuration could not be resolved: {site.problem.message}
          </p>
        ) : null}
        {readProblems.map((problem) => (
          <p key={problem} className="text-destructive text-sm" data-testid="overview-read-problem">
            {problem}
          </p>
        ))}
        {reading ? <p className="text-muted-foreground text-sm">Reading…</p> : null}
        {items.length === 0 && answered ? (
          <p className="text-muted-foreground flex items-center gap-1.5 text-sm">
            <CircleCheck className="text-success size-4 shrink-0" aria-hidden="true" />
            Nothing needs attention.
          </p>
        ) : null}
        {items.length > 0 ? (
          <ul className="grid gap-2" data-testid="overview-attention">
            {items.map((item) => (
              <li key={item.text}>
                <a href={item.href} className="hover:bg-muted flex items-start gap-2 rounded-md p-2 text-sm">
                  <CircleAlert className="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span className="flex-1">{item.text}</span>
                  <ArrowRight className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
                </a>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}

function QuickActions({ siteId, codeWaits }: { siteId: string; codeWaits: boolean }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Quick actions</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-2">
        <Button asChild variant="outline" className="justify-start">
          <a href={siteHash(siteId, 'pages')}>
            <FileText aria-hidden="true" /> Review and publish pages
          </a>
        </Button>
        <Button asChild variant="outline" className="justify-start">
          <a href={siteHash(siteId, 'frontend')}>
            {codeWaits ? <Rocket aria-hidden="true" /> : <GitBranch aria-hidden="true" />}{' '}
            {codeWaits ? 'Release the new code' : 'Frontend code'}
          </a>
        </Button>
      </CardContent>
    </Card>
  );
}

export function OverviewScreen({ site }: { site: SiteView }) {
  const { reloadSite } = useApp();
  const code = useRollout(site);
  // The strip of Pages, read the same way; whenever it reads the release view again, the code too.
  const path = useSitePath(site, code.load);
  const { release, view, ops } = path;
  const rollout = code.rollout;
  const ready = rollout?.available ? rollout : null;
  const running = ops.jobs.filter((j) => j.state === 'running');
  const attention = attentionItems(site, view, ready);
  // "Nothing needs attention" only once every read answered: a pending or failed read proves nothing.
  const readProblems = [
    release && !release.available ? `The preview state could not be read: ${release.reason}` : null,
    rollout && !rollout.available ? `The code state could not be read: ${rollout.reason}` : null,
  ].filter((p): p is string => p !== null);
  const releaseUnanswered = release === null && path.loadError === null;
  const reading = !site.problem && (releaseUnanswered || rollout === null);
  // A failed release read is the read-error banner under the strip, not a line here.
  const answered = !site.problem && !reading && readProblems.length === 0 && path.loadError === null;
  const label = sourceLabel(path.strip.sources);
  const pagesLink = { href: siteHash(site.id, 'pages'), text: 'review them in Pages' };
  const readAgain = () => {
    void path.loadRelease();
    void reloadSite();
  };

  return (
    <>
      <PageHeader
        title="Overview"
        description={`An edit travels ${label.long} → preview → live; the code is released on its own.`}
      />
      <PathStrip {...path.strip} nextLink={pagesLink} livePages={view?.live?.pages ?? null} />
      {view ? (
        <div className="mb-4">
          <LinkNote links={view.links} siteId={site.id} />
        </div>
      ) : null}
      <ReadError error={path.loadError} okAt={path.releaseOkAt} loading={path.loading} onRetry={readAgain} />
      <TakeOutcome path={path} pages={view?.pages ?? []} onFetchAgain={path.startTake} />

      <div className="grid gap-4 md:grid-cols-3">
        <CodeCard site={site} rollout={rollout} previewBase={view?.links.preview.base ?? null} />
        <NeedsAttention
          site={site}
          items={attention}
          readProblems={readProblems}
          reading={reading}
          answered={answered}
        />
        <QuickActions siteId={site.id} codeWaits={Boolean(ready?.pending)} />
      </div>

      <section className="mt-4 grid gap-2" aria-labelledby="overview-running">
        <h2 id="overview-running" className="text-base font-semibold">
          Running now
        </h2>
        {running.length === 0 ? (
          <p className="text-muted-foreground text-sm">Nothing runs on this site in this admin.</p>
        ) : null}
        {running.map((job) => (
          <JobRow key={job.id} job={job} jobs={ops.jobs} onCancel={(j) => void ops.cancel(j)} />
        ))}
      </section>

      {site.problem ? null : (
        <div className="mt-6">
          <SiteDiagram site={site} release={diagramRelease(release, path.loadError)} onRetry={readAgain} />
        </div>
      )}
    </>
  );
}
