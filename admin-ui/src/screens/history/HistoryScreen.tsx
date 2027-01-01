// Website history (src/history/*): the published versions of the site (the committed live chain), newest
// first, on one thread (VersionThread.tsx), with the selected version in the panel beside it. «Browse
// version 3» opens that exact version read-only on its own history host, starting at a page that exists in
// it; a missing page is never replaced by current content. «Make live again…» (MakeLive.tsx) is the one
// action here that changes the website, after a confirmation, as a new version. The zone of every time is
// said once, in the header.
//
// Named versions (src/history/names.ts; overnight task 2026-10-25 §D): an
// optional human-readable name on a published version — a label only, stored
// separately from the publication. Two views: "Named versions" (default when
// any exist) and "All publications". Names are always rendered as text.
import type { SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { versionActions } from './actions';
import { FindAt, HistoryNotices, SelectedVersion } from './HistorySections';
import { HistoryTabs } from './HistoryTabs';
import { MakeLiveOverlays, useMakeLive } from './MakeLive';
import { NameDialogs } from './NameDialog';
import { useVersions } from './useVersions';
import { zoneLabel } from './version-text';
import { AllList, NamedList, ViewTabs } from './VersionLists';

import { PageHeader } from '@/components/page-header';

export function HistoryScreen({ site, release: routeRelease = null }: { site: SiteView; release?: string | null }) {
  const { api } = useApp();
  const versions = useVersions(site, routeRelease);
  const {
    page,
    entries,
    error,
    loading,
    load,
    refresh,
    names,
    loadNames,
    checks,
    when,
    setWhen,
    at,
    opening,
    setChosenView,
    editing,
    setEditing,
    notice,
    setNotice,
    fetched,
    namedVersions,
    nameOf,
    view,
    selectedId,
    selectedEntry,
    selectedName,
    select,
  } = versions;
  const { check, browse, findAt, chooseView } = versionActions({ api, site, ...versions });
  const makeLive = useMakeLive(site, page, entries, () => void refresh());
  const generations = new Map(entries.map((entry) => [entry.release, entry.generation]));

  const browsable = page?.browsable ?? true;
  const namesReady = names.state === 'done';
  const fetchedSelected = selectedId ? fetched[selectedId] : undefined;
  return (
    <>
      <PageHeader
        title="History"
        actions={
          <span className="text-muted-foreground text-[0.8125rem]" data-testid="history-zone">
            {zoneLabel()}
          </span>
        }
      />
      <HistoryTabs siteId={site.id} activity={false} />
      <HistoryNotices
        page={page}
        browsable={browsable}
        error={error}
        names={names}
        notice={notice}
        setNotice={setNotice}
      />
      <MakeLiveOverlays state={makeLive} />
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="grid min-w-0 content-start gap-3">
          <ViewTabs view={view} chooseView={chooseView} names={names} />
          {view === 'named' ? (
            <NamedList
              namedVersions={namedVersions}
              selectedId={selectedId}
              select={select}
              entries={entries}
              chooseView={chooseView}
              names={names}
              loadNames={loadNames}
            />
          ) : (
            <AllList
              entries={entries}
              generations={generations}
              nameOf={nameOf}
              selectedId={selectedId}
              select={select}
              loading={loading}
              page={page}
              load={load}
            />
          )}
          <FindAt findAt={findAt} when={when} setWhen={setWhen} at={at} entries={entries} />
        </div>
        <div className="grid min-w-0 gap-4">
          <SelectedVersion
            site={site}
            entries={entries}
            generations={generations}
            selectedEntry={selectedEntry}
            selectedName={selectedName}
            namesReady={namesReady}
            browsable={browsable}
            opening={opening}
            checks={checks}
            check={check}
            browse={browse}
            setEditing={setEditing}
            fetchedSelected={fetchedSelected}
            routeRelease={routeRelease}
            loading={loading}
            page={page}
            makeLive={makeLive.actionFor}
          />
        </div>
      </div>
      <NameDialogs
        site={site}
        editing={editing}
        names={names}
        loadNames={loadNames}
        setEditing={setEditing}
        setNotice={setNotice}
        setChosenView={setChosenView}
        select={select}
      />
    </>
  );
}
