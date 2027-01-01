// Pages, the site home (approved mock 2026-12-05): what needs attention, the
// strip Sources → Preview → Live with its one action, the result of the last action, and the pages as a tree
// or a list read a part at a time from the Pages API (use-pages-data.ts), with a proof mark per page.
//
// Publishing keeps its rules: the selection belongs to the preview it was made in, and that one stays on the screen
// until the person asks for a later one (newer-preview.tsx); it may name whole folders or «everything except»
// (select-rules.ts), and the server resolves it against the reviewed preview before the confirmation lists every page;
// the publication sends that list with the reviewed `expect`, which the engine re-checks. Blocked reasons are shown
// before submission.
//
// The screen reads its state itself (../path/use-site-path.ts): while the tab is visible it notices a new preview or
// another live version within seconds, and edits waiting in the sources once a minute.
import { useCallback, useMemo, useRef } from 'react';

import { CoreClient } from '../../api/core';
import type { Job, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { PageHeader } from '../../components/page-header';
import { unknownPreview } from '../../publication-state';
import { CacheRefreshWarning, ProblemNotice } from '../shared';
import { pendingByPage, sourceLabel } from '../path/path-state';
import { ReadError } from '../path/ReadError';
import { type SitePath, useSitePath } from '../path/use-site-path';
import { waitingForPush } from '../sources/cli-push';
import { blockedReasons, staleSelectedSources } from './blocked-reasons';
import { EmptyPages } from './EmptyPages';
import { LiveMoved } from '../live-change/LiveMoved';
import { PagesLiveDialogs, usePagesLiveChanges } from './live-changes';
import { GraphPickStart } from './GraphPickBar';
import { NeedsAttention, useRollout } from './NeedsAttention';
import { NewerPreview, useNewerPreview } from './newer-preview';
import { PagesActivity } from './PagesActivity';
import { PagesDrawer } from './PagesDrawer';
import { PagesSheet } from './PagesSheet';
import { PreviewStatus } from './PreviewNotices';
import { ProofStrip, type StripActionProps } from './ProofStrip';
import { AttemptFailed, PublishBanners, SiteNotices } from './PublishBanners';
import { BlockedReasonList, StaleSources } from './PublishBlocks';
import { PublishConfirm } from './PublishConfirm';
import { CommitNotKnown } from './PublishUnfinished';
import { liveSegment, sourcesSegment, stripAction } from './strip-state';
import { useGraphPick } from './use-graph-pick';
import { usePagesData } from './use-pages-data';
import { usePagesQuery } from './use-pages-query';
import { type PageRules, usePageRules } from './use-page-rules';
import { usePageRoute } from './usePageRoute';
import { usePublishFlow } from './use-publish-flow';
import { usePublishFollow } from './usePublishFollow';

const unknownPreviewOf = (path: SitePath): Job | null => unknownPreview(path.ops.jobs, path.now?.lastAttempt ?? null);

/** The last preview update failed, and none runs now. */
function previewFailed(path: SitePath): boolean {
  if (unknownPreviewOf(path)) return false;
  const attempt = path.now?.lastAttempt;
  return Boolean(attempt && (attempt.outcome === 'failed' || attempt.outcome === 'cancelled') && !path.runningPreview);
}

/**
 * Why Publish is refused now (the server's evidence, the running jobs and this tab's selection). `shown`: the rows on
 * screen are of the reviewed preview; until then nothing can be published unseen. Nor is a preview that is not the
 * newest any more: the line that offers the later one says so.
 */
function usePublishBlocked(site: SiteView, path: SitePath, rules: PageRules, shown: boolean) {
  const staleSources = site.sources.filter((s) => s.mode === 'snapshot' && s.stale);
  const staleSelected = staleSelectedSources(staleSources, rules.selectedPages, rules.useSelected);
  const selected = rules.selectedPages.map((p) => p.pageId);
  const facts = { site, view: path.view, runningPreview: path.runningPreview, runningPublish: path.runningPublish };
  const reasons = blockedReasons({ ...facts, selected, cleared: rules.cleared, staleSelected });
  const refused = reasons.some((r) => r.code !== 'NOTHING_SELECTED');
  const isReady = Boolean(path.view?.expect) && !path.isNewer && rules.isOne && shown;
  const blocked = refused || Boolean(site.problem) || !isReady;
  return { reasons, blocked, staleSources };
}

function stripOf(
  site: SiteView,
  path: SitePath,
  rules: PageRules,
  extra: Pick<StripActionProps, 'onPublish' | 'stamp' | 'undo' | 'choosingForGraph'> & { blocked: boolean },
): StripActionProps {
  const { one, two, three } = path.strip;
  const quiet = new Set(site.sources.filter((s) => !s.enabled).map((s) => s.id));
  const facts = {
    one,
    two,
    three,
    previewFailed: previewFailed(path),
    sourceHeldUp: site.sources.some((s) => s.stale && !quiet.has(s.id)),
  };
  const action = stripAction({
    hasPreview: two.state !== 'none',
    awaitsPages: waitingForPush(site.sources).length > 0,
    previewRunning: Boolean(path.runningPreview),
    publishRunning: Boolean(path.runningPublish),
    differing: two.differing,
    selected: rules.count,
    waiting: one.waiting,
    updateOffered: one.button.primary && !one.button.disabled,
    publishing: path.runningPublish?.pages?.length ?? 0,
  });
  const firstSource = site.sources.find((s) => s.enabled)?.displayName ?? null;
  const segments = { sources: sourcesSegment(facts), live: liveSegment(facts) };
  return {
    action,
    segments,
    publishBlocked: extra.blocked,
    choosingForGraph: extra.choosingForGraph,
    onPublish: extra.onPublish,
    resolving: rules.resolving,
    stamp: extra.stamp,
    undo: extra.undo,
    firstSource,
  };
}

/** The last preview update, when it did not end well: what came of it is not known, or it failed. */
function PreviewTrouble({ path, onSettled }: { path: SitePath; onSettled: () => void }) {
  const unknown = unknownPreviewOf(path);
  if (unknown) {
    const attrs = { 'data-testid': 'attempt-unknown' };
    return <CommitNotKnown job={unknown} dismiss={null} onSettled={onSettled} attrs={attrs} />;
  }
  const { now: view, runningPreview, followedPreview, ops } = path;
  return <AttemptFailed {...{ view, runningPreview, followedPreview, ops }} />;
}

export function PagesScreen({ site, pageId }: { site: SiteView; pageId: string | null }) {
  const app = useApp();
  const core = useMemo(() => new CoreClient(app.api), [app.api]);
  const code = useRollout(site);
  const chosen = useRef(false);
  const path = useSitePath(site, () => chosen.current, code.load);
  const { view, now, ops, loadRelease } = path;
  const onStale = useCallback(() => void loadRelease(), [loadRelease]);
  const { query, setQuery } = usePagesQuery(site.id, view?.pages.length ?? null);
  const releases = { site: site.id, preview: view?.preview?.release ?? null, live: view?.live?.release ?? null };
  const data = usePagesData(core, releases, query, onStale);
  const summaries = data.tree.data.summaries;
  const liveNow = now?.live?.release ?? null;
  const rules = usePageRules(site, view, (folder) => summaries.get(folder)?.toPublish, data.rowsOf, liveNow);
  const follow = usePublishFollow({ ...path, view: now });
  const changes = usePagesLiveChanges(site, now, loadRelease);
  const pendingPages = useMemo(() => pendingByPage(path.pending.data), [path.pending.data]);
  const { reasons, blocked, staleSources } = usePublishBlocked(site, path, rules, data.shown);
  const openConfirm = usePublishFlow(core, site, path, rules, blocked);
  const route = usePageRoute(site, view, pageId);
  const graphPick = useGraphPick(site.id, view?.live ? 'live' : 'preview');
  const choosingForGraph = graphPick?.on ?? false;
  const isBusy = pageId !== null || choosingForGraph || changes.isAsking;
  const newer = useNewerPreview({ path, rules, query, follow, isBusy });
  chosen.current = newer.isChosen;
  const label = sourceLabel(path.strip.sources);
  const startPreview = () => {
    rules.setCleared(false);
    path.startTake();
  };
  const published = follow.followedPublish;
  const stamp = published?.state === 'succeeded' && published.result?.siteRelease === liveNow;
  const undo = path.runningPublish ? null : changes.undoOffer;
  const strip = stripOf(site, path, rules, { onPublish: openConfirm, stamp, undo, blocked, choosingForGraph });
  const sources = site.sources.map((s) => ({ id: s.id, name: s.displayName }));
  const failed = <PreviewTrouble path={path} onSettled={onStale} />;

  return (
    <>
      <PageHeader
        title="Pages"
        actions={graphPick && !graphPick.on && view?.preview ? <GraphPickStart pick={graphPick} /> : null}
      />
      <NeedsAttention
        site={site}
        view={view}
        rollout={code.rollout}
        failed={unknownPreviewOf(path) || previewFailed(path) ? failed : null}
      />
      <ReadError
        error={path.loadError}
        okAt={path.releaseOkAt}
        loading={path.loading}
        onRetry={() => void loadRelease()}
      />
      <ProblemNotice site={site} />
      <CacheRefreshWarning site={site} />
      <SiteNotices site={site} ops={ops} />
      <ProofStrip props={{ ...path.strip, onTake: startPreview }} strip={strip} />
      <PublishBanners
        site={site}
        path={path}
        view={now}
        followed={follow.followed}
        followedPublish={follow.followedPublish}
        dismissPublish={follow.dismissPublish}
        runningPublish={path.runningPublish}
        cleared={rules.cleared}
        setCleared={rules.setCleared}
        startPreview={startPreview}
        changes={changes}
      />
      {changes.isClosed ? <LiveMoved /> : null}
      {path.isNewer ? <NewerPreview onShow={newer.showNewest} /> : null}
      {rules.resolveError ? (
        <p role="alert" className="text-destructive mb-4 text-sm" data-testid="selection-error">
          {rules.resolveError}
        </p>
      ) : null}
      <StaleSources
        staleSources={staleSources}
        selectedPages={rules.selectedPages}
        useSelected={rules.useSelected}
        setUseSelected={rules.setUseSelected}
      />
      <BlockedReasonList
        site={site}
        view={view}
        reasons={reasons}
        startPreview={startPreview}
        runningPreview={path.runningPreview}
        runningPublish={path.runningPublish}
        ops={ops}
        sourceName={(id) => sources.find((s) => s.id === id)?.name ?? id}
      />
      <PreviewStatus site={site} release={path.release} view={view} />
      {view && !view.preview ? <EmptyPages awaitsPages={waitingForPush(site.sources).length > 0} /> : null}
      {view?.preview ? (
        <PagesSheet
          data={data}
          query={query}
          setQuery={setQuery}
          selection={rules}
          graphPick={graphPick}
          canPick={!site.problem && Boolean(view.expect) && rules.isOne}
          sources={sources}
          pending={new Set(pendingPages.keys())}
          onOpen={route.openPage}
        />
      ) : null}
      <PagesActivity
        site={site}
        view={view}
        ops={ops}
        settle={follow.settle}
        snapshotSources={site.sources.filter((s) => s.mode === 'snapshot')}
      />
      <PagesDrawer
        site={site}
        path={path}
        pageId={pageId}
        route={route}
        selected={rules.selectedPages.map((p) => p.pageId)}
        toggle={rules.toggle}
        pendingPages={pendingPages}
        label={label}
        startPreview={startPreview}
        unpublishFor={changes.unpublishFor}
        showNewest={newer.showNewest}
      />
      <PublishConfirm
        site={site}
        view={view}
        confirm={rules.confirm}
        setConfirm={rules.setConfirm}
        one={path.one}
        label={label}
        ops={ops}
        setFollowed={follow.setFollowed}
        showNewest={path.isNewer ? newer.showNewest : null}
      />
      <PagesLiveDialogs state={changes} view={now} />
    </>
  );
}
