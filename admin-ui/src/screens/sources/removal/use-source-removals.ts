// The one hook of the removal of sources: who may do it, the removal in the dialog, those that go on without it, and
// what is left of earlier ones. The steps are in removal-run.ts.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import type { CoreClient } from '../../../api/core';
import type { RemovePlan } from '../../../api/source-removal-types';
import type { SiteView } from '../../../api/types';
import { useApp } from '../../../app-context';
import { useCore, useSiteAccess } from '../../live-change/use-live-change';
import { planIn } from './answers';
import { removalServer } from './removal-server';
import { type Candidate, type RemovedRow, candidatesOf, isProbeUnread, rowOf, rowsOf } from './removed-rows';
import { type OpenRemoval, type SiteRemovals, removalsOf } from './site-removals';

/** `isWhole`: false when something could not be read; null: nothing is read yet. */
export interface RowsRead {
  rows: RemovedRow[];
  isWhole: boolean | null;
}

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

async function readRows(core: CoreClient, site: SiteView): Promise<RowsRead> {
  const { retired = [] } = await core.sourcesList(site.id);
  const rows: (RemovedRow | null)[] = [];
  let isWhole = true;
  // One after the other: each plan looks at releases and folders.
  for (const candidate of candidatesOf(site, retired)) {
    const plan = await planNow(core, site.id, candidate).catch(() => null);
    if (isProbeUnread(candidate, plan)) isWhole = false;
    rows.push(rowOf(candidate, plan));
  }
  return { rows: rowsOf(rows), isWhole };
}

/** `mark`: another value reads them again. What was read stays when a later read fails. */
function useRows(site: SiteView, isAllowed: boolean, mark: number): RowsRead {
  const core = useCore();
  const [read, setRead] = useState<RowsRead>({ rows: [], isWhole: null });
  useEffect(() => {
    if (!isAllowed) return undefined;
    let isCurrent = true;
    readRows(core, site).then(
      (now) => isCurrent && setRead(now),
      () => isCurrent && setRead(({ rows }) => ({ rows, isWhole: false })),
    );
    return () => {
      isCurrent = false;
    };
  }, [core, site, isAllowed, mark]);
  return read;
}

/**
 * Reads what a removal changed (the settings, this site) once nobody looks at it any more. The screen stays, with every
 * draft on it. When that fails, the next «Try again» (`mark`) does it too.
 */
function useFreshSite(removals: SiteRemovals, siteId: string, mark: number, onFresh: () => void) {
  const { refreshInPlace } = useApp();
  const isOver = removals.isStale && removals.open === null && removals.working().length === 0;
  useEffect(() => {
    if (!isOver) return;
    refreshInPlace(siteId).then(
      (isShown) => {
        if (!isShown) return;
        removals.isStale = false;
        onFresh();
      },
      () => undefined,
    );
  }, [isOver, removals, siteId, mark, refreshInPlace, onFresh]);
}

/** `onFresh`: the settings and the site were read again after a removal. */
export function useSourceRemovals(site: SiteView, onFresh: () => void): SourceRemovals {
  const { api } = useApp();
  const access = useSiteAccess(site.id);
  const isAllowed = access?.actions['site.admin'] ?? null;
  const removals = removalsOf(api, site.id, () => removalServer(api, site.id));
  useSyncExternalStore(removals.subscribe, () => removals.version);
  const [mark, setMark] = useState(0);
  const readAgain = useCallback(() => setMark((now) => now + 1), []);
  useFreshSite(removals, site.id, mark, onFresh);
  const rows = useRows(site, isAllowed === true, mark);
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
