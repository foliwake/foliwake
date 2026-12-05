// Pages: review and explicitly publish (the workspace's default destination).
// Rebuilt from the former Preview & publish screen with its rules unchanged: one preparation action ("Update
// preview", the one verb for it on every screen); review links built by the server; the selection is never hidden
// by a filter and survives filter changes; a new preview clears it and says
// so; blocked reasons are shown before submission; the confirmation names
// every selected page and the exact prepared version (`expect`), which the
// engine re-checks (PUBLISH_PREVIEW_CHANGED, …). Release, snapshot and code
// IDs appear only under Technical details. shadcn/ui prototype (2026-11-12):
// same state and rules, new components.
//
// Path strip (design 2026-11-13): the header is the path of an edit, source → preview → live
// (../path/PathStrip.tsx, states in path-state.ts); «Reload» is gone. The screen reads its state
// itself, exactly like Overview (../path/use-site-path.ts): the cheap pending check every 60 s while
// the tab is visible (and on return to it), the release view again when that check's refs moved,
// when an operation ends, and while a cache update of live is pending. Besides that, only the jobs
// of this site are polled while one runs (and an elapsed-time display of a running job).
import { useMemo } from 'react';

import type { SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { PageHeader } from '../../components/page-header';
import { CacheRefreshWarning, ProblemNotice } from '../shared';
import { PathStrip } from '../path/PathStrip';
import { pendingByPage, sourceLabel } from '../path/path-state';
import { ReadError } from '../path/ReadError';
import { type SitePath, useSitePath } from '../path/use-site-path';
import { blockedReasons, staleSelectedSources } from './blocked-reasons';
import { filterPages, pageFolders, sortedPages, sourcesWithPages as sourcesOf } from './filters';
import { textButton } from './links';
import { PageDrawer } from './PageDrawer';
import { PageFilterBar, PageListView, PreviewStatus } from './PageList';
import { PagesActivity } from './PagesActivity';
import { previewPage } from './preview-page';
import { AttemptFailed, PublishBanners, SiteNotices } from './PublishBanners';
import { PublishConfirm } from './PublishConfirm';
import { hiddenCount } from './selection';
import { BlockedReasonList, SelectionFooter, StaleSources } from './SelectionFooter';
import { usePageFilters } from './usePageFilters';
import { usePageRoute } from './usePageRoute';
import { usePageSelection } from './usePageSelection';
import { usePublishFollow } from './usePublishFollow';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card } from '@/components/ui/card';

/** «Update preview» from Pages: the notice of a selection cleared by the previous preview goes away. */
function startPreviewOf(path: SitePath, setCleared: (cleared: boolean) => void) {
  return () => {
    setCleared(false);
    path.startTake();
  };
}

export function PagesScreen({ site, pageId }: { site: SiteView; pageId: string | null }) {
  const app = useApp();
  const path = useSitePath(site);
  const { release, view, ops, pending, runningPreview, runningPublish, followedPreview, loadRelease, one } = path;
  const { selected, setSelected, confirm, setConfirm, useSelected, setUseSelected, cleared, setCleared, publishable, toggle } =
    usePageSelection(site, view);
  const { followed, setFollowed, settle, followedPublish, dismissPublish } = usePublishFollow({ ...path, view });
  const filters = usePageFilters(site, view?.pages.length ?? 0);
  const { statusFilter, setStatusFilter, viewMode } = filters;

  const pendingPages = useMemo(() => pendingByPage(pending.data), [pending.data]);
  const snapshotSources = site.sources.filter((s) => s.mode === 'snapshot');
  const staleSources = snapshotSources.filter((s) => s.stale);

  const startPreview = startPreviewOf(path, setCleared);

  // ---- pages, filters and selection (§1, §1.1): rows sorted by path; folder, source and status
  // filters and the search combine; filtering never changes the selection.
  const pages = sortedPages(view?.pages ?? []);
  const folders = pageFolders(pages);
  const sourceName = (id: string) => site.sources.find((s) => s.id === id)?.displayName ?? id;
  const sourcesWithPages = sourcesOf(pages, sourceName);
  const { needle, visible, visibleIds, nothingDiffers } = filterPages(pages, filters);
  const hidden = hiddenCount(selected, visibleIds);
  const differing = pages.filter((p) => p.selectable).length;

  // ---- blocked reasons (§5): the server's evidence, the running jobs, and this tab's selection
  const selectedPages = pages.filter((p) => selected.includes(p.pageId));
  const staleSelected = staleSelectedSources(staleSources, selectedPages, useSelected);
  const reasons = blockedReasons({ site, view, runningPreview, runningPublish, selected, cleared, staleSelected });
  const blocked = reasons.length > 0 || Boolean(site.problem) || !view?.expect;

  const openConfirm = () => {
    if (blocked || !view?.expect || !view.preview) return;
    setConfirm({ pages: [...selectedPages], expect: view.expect, useSelected: useSelected.filter((id) => staleSources.some((s) => s.id === id)), previewAt: view.preview.at, others: pages.filter((p) => p.selectable && !selected.includes(p.pageId)).length });
  };

  // ---- the page drawer follows the route (usePageRoute.ts).
  const { drawerPage, openPage, closePage } = usePageRoute(site, view, pageId);

  const label = sourceLabel(snapshotSources.length ? snapshotSources : site.sources);

  return (
    <>
      <PageHeader title="Pages" description={`An edit travels ${label.long} → preview → live. Live changes only when you publish.`} />
      <PathStrip {...path.strip} nextLink={{ href: '#pages-list', text: 'select them below' }} />
      <ReadError
        error={path.loadError}
        okAt={path.releaseOkAt}
        loading={path.loading}
        onRetry={() => void loadRelease()}
      />
      <ProblemNotice site={site} />
      <CacheRefreshWarning site={site} />
      <SiteNotices site={site} ops={ops} />

      <PublishBanners
        site={site}
        path={path}
        view={view}
        followed={followed}
        followedPublish={followedPublish}
        dismissPublish={dismissPublish}
        runningPublish={runningPublish}
        cleared={cleared}
        setCleared={setCleared}
        startPreview={startPreview}
      />

      <AttemptFailed view={view} runningPreview={runningPreview} followedPreview={followedPreview} ops={ops} />

      <Card className="gap-0 py-0" aria-labelledby="pages-title" data-testid="pages-panel">
        <h2 id="pages-title" className="sr-only">
          Pages
        </h2>
        <PreviewStatus site={site} release={release} view={view} />

        <PageFilterBar view={view} filters={filters} folders={folders} sourcesWithPages={sourcesWithPages} sourceName={sourceName} />

        <PageListView
          site={site}
          view={view}
          visible={visible}
          viewMode={viewMode}
          needle={needle}
          selected={selected}
          setCleared={setCleared}
          setSelected={setSelected}
          sourceName={sourceName}
          openPage={openPage}
          previewPage={(page) => previewPage(app.api, site, ops, page)}
          pendingPages={pendingPages}
          label={label}
          toggle={toggle}
          nothingDiffers={nothingDiffers}
          statusFilter={statusFilter}
          setStatusFilter={setStatusFilter}
          waiting={path.one.waiting}
        />

        <SelectionFooter
          site={site}
          view={view}
          selected={selected}
          setSelected={setSelected}
          hidden={hidden}
          differing={differing}
          setCleared={setCleared}
          publishable={publishable}
          blocked={blocked}
          openConfirm={openConfirm}
        />
        <StaleSources staleSources={staleSources} selectedPages={selectedPages} useSelected={useSelected} setUseSelected={setUseSelected} />
        <BlockedReasonList
          site={site}
          view={view}
          reasons={reasons}
          startPreview={startPreview}
          runningPreview={runningPreview}
          runningPublish={runningPublish}
          ops={ops}
          sourceName={sourceName}
        />
      </Card>

      <PagesActivity site={site} view={view} ops={ops} settle={settle} snapshotSources={snapshotSources} />

      {pageId && view && !drawerPage ? <PageNotListed onBack={closePage} /> : null}
      {drawerPage && view ? (
        <PageDrawer
          key={drawerPage.pageId}
          site={site}
          view={view}
          page={drawerPage}
          selected={selected.includes(drawerPage.pageId)}
          onSelect={(on) => toggle(drawerPage.pageId, on)}
          onClose={closePage}
          onRefresh={() => void loadRelease()}
          pending={pendingPages.get(drawerPage.pageId) ?? null}
          sourceShort={label.short}
          sourceLong={label.long}
          takeDisabled={one.button.disabled || one.state === 'running'}
          onTake={startPreview}
          onPreviewPage={() => previewPage(app.api, site, ops, drawerPage)}
        />
      ) : null}

      <PublishConfirm
        site={site}
        view={view}
        confirm={confirm}
        setConfirm={setConfirm}
        one={one}
        label={label}
        ops={ops}
        setFollowed={setFollowed}
      />
    </>
  );
}

/** The route names a page the list does not have (#/sites/<id>/pages/<pageId>). */
function PageNotListed({ onBack }: { onBack: () => void }) {
  return (
    <Alert variant="warning" className="mt-4" role="status" data-testid="page-not-listed">
      <AlertDescription>
        <p>
          That page is not in the current list.{' '}
          <button type="button" className={textButton} onClick={onBack}>
            Back to all pages
          </button>
        </p>
      </AlertDescription>
    </Alert>
  );
}
