// The one hook of the removal of sources: who may do it, the removal in the dialog, those that go on without it, and
// what is left of earlier ones. The steps are in removal-run.ts.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import type { CoreClient } from '../../../api/core';
import type { RemovePlan } from '../../../api/source-removal-types';
import type { Job, SiteView } from '../../../api/types';
import { useApp } from '../../../app-context';
import { useCore, useSiteAccess } from '../../live-change/use-live-change';
import { planIn } from './answers';
import { removalServer } from './removal-server';
import { type Candidate, type RemovedRow, candidatesOf, rowOf, rowsOf } from './removed-rows';
import { type OpenRemoval, type SiteRemovals, removalsOf } from './site-removals';

/** `loading`: nothing is said yet. */
export type RowsRead = { state: 'loading' } | { state: 'ready'; rows: RemovedRow[] } | { state: 'failed' };

export interface SourceRemovals {
  /** Null: not known, or the server cannot say. */
  isAllowed: boolean | null;
  open: OpenRemoval | null;
  working: OpenRemoval[];
  rows: RowsRead;
  show: (source: string, name: string) => void;
  startAgain: () => void;
  hide: () => void;
  readAgain: () => void;
  /** The source whose row takes the focus now; asked once. */
  takeFocus: () => string | null;
}

/** Null: its plan could not be read. */
async function planNow(core: CoreClient, site: string, { source }: Candidate): Promise<RemovePlan | null> {
  return core.removeSourcePlan(site, source).then(
    (answer) => planIn(answer, { site, source }),
    () => null,
  );
}

async function readRows(core: CoreClient, site: SiteView, jobs: readonly Job[]): Promise<RemovedRow[]> {
  const { retired = [] } = await core.sourcesList(site.id);
  const rows: (RemovedRow | null)[] = [];
  // One after the other: each plan looks at releases and folders.
  for (const candidate of candidatesOf(site, retired, jobs)) {
    rows.push(rowOf(candidate, await planNow(core, site.id, candidate).catch(() => null)));
  }
  return rowsOf(rows);
}

/** `mark`: another value reads them again. */
function useRows(site: SiteView, jobs: readonly Job[], isAllowed: boolean, mark: number): RowsRead {
  const core = useCore();
  const [read, setRead] = useState<RowsRead>({ state: 'loading' });
  // Another failure of a job may tell that removals were lost.
  const failures = jobs.map((job) => job.code ?? '').join();
  useEffect(() => {
    if (!isAllowed) return undefined;
    let isCurrent = true;
    readRows(core, site, jobs).then(
      (rows) => isCurrent && setRead({ state: 'ready', rows }),
      () => isCurrent && setRead({ state: 'failed' }),
    );
    return () => {
      isCurrent = false;
    };
    // `jobs` is another list after each poll; `failures` is what matters of it.
  }, [core, site, isAllowed, mark, failures]);
  return read;
}

/** Reads the settings and the rows again once a removal changed something and nobody looks at it any more. */
function useFreshSite(removals: SiteRemovals, readRowsAgain: () => void) {
  const { reloadAll } = useApp();
  const { open, isStale } = removals;
  const isOver = isStale && open === null && removals.working().length === 0;
  useEffect(() => {
    if (!isOver) return;
    removals.isStale = false;
    void reloadAll().then(readRowsAgain);
  }, [isOver, removals, reloadAll, readRowsAgain]);
}

export function useSourceRemovals(site: SiteView, jobs: readonly Job[]): SourceRemovals {
  const { api } = useApp();
  const access = useSiteAccess(site.id);
  const isAllowed = access?.actions['site.admin'] ?? null;
  const removals = removalsOf(api, site.id, () => removalServer(api, site.id));
  useSyncExternalStore(removals.subscribe, () => removals.version);
  const [mark, setMark] = useState(0);
  const readAgain = useCallback(() => setMark((now) => now + 1), []);
  useFreshSite(removals, readAgain);
  const rows = useRows(site, jobs, isAllowed === true, mark);
  const takeFocus = useCallback(() => {
    const source = removals.focusNext;
    removals.focusNext = null;
    return source;
  }, [removals]);
  return {
    isAllowed,
    open: removals.open,
    working: removals.working(),
    rows,
    show: (source, name) => removals.show(source, name),
    startAgain: () => removals.startAgain(),
    hide: () => removals.hide(),
    readAgain,
    takeFocus,
  };
}
