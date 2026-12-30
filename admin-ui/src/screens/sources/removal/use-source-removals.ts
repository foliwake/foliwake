// The one hook of the removal of sources: who may do it, the removal in the dialog, those that go on without it, and
// what is left of earlier ones. The steps are in removal-run.ts.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import type { CoreClient } from '../../../api/core';
import type { RemovePlan } from '../../../api/source-removal-types';
import type { Job, SiteView } from '../../../api/types';
import { useApp } from '../../../app-context';
import { useCore, useSiteAccessRead } from '../../live-change/use-live-change';
import { planIn } from './answers';
import { stoppedIn } from './preview-follow';
import { operationsIn } from './preview-work';
import { removalServer } from './removal-server';
import {
  type Candidate,
  type RemovedRow,
  candidatesOf,
  isProbeUnread,
  isRefusedForLost,
  isUnderway,
  rowOf,
  rowsOf,
  withStopped,
} from './removed-rows';
import { type OpenRemoval, type SettledRemoval, type SiteRemovals, removalsOf } from './site-removals';

/** `isWhole`: false when something could not be read; null: nothing is read yet. */
export interface RowsRead {
  rows: RemovedRow[];
  isWhole: boolean | null;
}

export interface SourceRemovals {
  /** Null: not known, or the server cannot say. */
  isAllowed: boolean | null;
  /** What the account may do could not be read; `readAgain` begins with it. */
  isAccessUnread: boolean;
  open: OpenRemoval | null;
  working: OpenRemoval[];
  /** Over, and what is left of them is not read yet. */
  settled: SettledRemoval[];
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

/** The preview that stopped halfway; null: none did, or it could not be read, and «Go on…» looks for it again. */
async function stoppedPreview(core: CoreClient, site: string): Promise<string | null> {
  return core.operations(site).then(
    (answer) => stoppedIn(operationsIn(answer, site))?.id ?? null,
    () => null,
  );
}

async function readRows(core: CoreClient, site: SiteView): Promise<RowsRead> {
  const { retired = [] } = await core.sourcesList(site.id);
  const read: { row: RemovedRow | null; plan: RemovePlan | null }[] = [];
  let isWhole = true;
  // One after the other: each plan looks at releases and folders.
  for (const candidate of candidatesOf(site, retired)) {
    const plan = await planNow(core, site.id, candidate).catch(() => null);
    if (isProbeUnread(candidate, plan)) isWhole = false;
    read.push({ row: rowOf(candidate, plan), plan });
  }
  const stopped = read.some(({ row, plan }) => isUnderway(row, plan)) ? await stoppedPreview(core, site.id) : null;
  return { rows: rowsOf(read.map(({ row, plan }) => withStopped(row, plan, stopped))), isWhole };
}

interface RowsWanted {
  site: SiteView;
  isAllowed: boolean;
  /** Work was refused for a lost removal: the rows are read again. */
  isRefused: boolean;
  /** Another value reads them again. */
  mark: number;
  onFresh: () => void;
}

/**
 * What is left, read after everything it is read from: once a removal changed something and nobody looks at it any
 * more, the settings and this site come first. The screen stays, with every draft on it. Whichever read fails, what was
 * shown stays, and the next «Try again» begins with the first of them.
 */
function useRows(removals: SiteRemovals, { site, isAllowed, isRefused, mark, onFresh }: RowsWanted): RowsRead {
  const core = useCore();
  const { refreshInPlace } = useApp();
  const [read, setRead] = useState<RowsRead>({ rows: [], isWhole: null });
  const isOver = removals.isStale && removals.open === null && !removals.isChanging();
  useEffect(() => {
    if (!isAllowed) return undefined;
    let isCurrent = true;
    const refresh = async () => {
      // The site that is shown then is another one: this effect runs again for it, and reads the rows.
      if (!(await refreshInPlace(site.id))) return;
      removals.isStale = false;
      onFresh();
    };
    const readAll = async () => {
      const now = await readRows(core, site);
      if (!isCurrent) return;
      setRead(now);
      removals.forgetSettled();
    };
    (isOver ? refresh() : readAll()).catch(() => isCurrent && setRead(({ rows }) => ({ rows, isWhole: false })));
    return () => {
      isCurrent = false;
    };
  }, [core, site, isAllowed, isRefused, mark, isOver, removals, refreshInPlace, onFresh]);
  return read;
}

/** `onFresh`: the settings and the site were read again after a removal. */
export function useSourceRemovals(site: SiteView, jobs: readonly Job[], onFresh: () => void): SourceRemovals {
  const { api } = useApp();
  const { access, isFailed: isAccessUnread, readAgain: readAccess } = useSiteAccessRead(site.id);
  const isAllowed = access?.actions['site.admin'] ?? null;
  const removals = removalsOf(api, site.id, () => removalServer(api, site.id));
  useSyncExternalStore(removals.subscribe, () => removals.version);
  const [mark, setMark] = useState(0);
  const readRowsAgain = useCallback(() => setMark((now) => now + 1), []);
  const rows = useRows(removals, {
    site,
    isAllowed: isAllowed === true,
    isRefused: isRefusedForLost(jobs),
    mark,
    onFresh,
  });
  const takeFocus = useCallback(() => {
    const source = removals.focusNext;
    removals.focusNext = null;
    return source;
  }, [removals]);
  return {
    isAllowed,
    isAccessUnread,
    open: removals.open,
    working: removals.working(),
    settled: removals.settled(),
    rows,
    show: (source, name) => removals.show(source, name),
    startAgain: () => removals.startAgain(),
    hide: () => removals.hide(),
    // The rows follow by themselves once it is known who may read them.
    readAgain: isAccessUnread ? readAccess : readRowsAgain,
    takeFocus,
  };
}
