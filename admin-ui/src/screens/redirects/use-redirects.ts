// What the Redirects screen reads, each part for itself: how many rows live, the preview and the changes have, the
// check of the source, and the list that is shown. A part that fails says so in its own place and leaves the others
// alone. "Read again" asks all of them anew, and each keeps what it shows until its new answer is there.
import { useEffect, useMemo, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type {
  RedirectChange,
  RedirectCheck,
  RedirectList,
  RedirectProblem,
  RedirectRow,
  RowsView,
} from '../../api/redirects-types';
import { failureOf } from '../media/use-answer';
import { type Page, type Paged, usePaged } from './use-paged';
import type { Counts, Heads, Told } from './words';

type Channel = 'live' | 'preview';

/** A page of the check: its problems as the rows, and the whole answer. `told` null: the site has no release. */
export type CheckPage = Page<RedirectProblem> & { told: RedirectCheck | null; channel: Channel | null };
export type AnyRow = RedirectRow | RedirectChange;

export interface RowsQuery {
  view: RowsView;
  find: string;
}

const NO_COUNTS: Counts = { heads: null, live: null, preview: null, changes: null };

interface Counted {
  heads: Heads | null;
  told: Told;
}

async function count(core: CoreClient, site: string, channel: RowsView, signal: AbortSignal): Promise<Counted> {
  try {
    const list = await core.redirectsList(site, { channel, limit: 1 }, signal);
    const heads = { live: list.live, preview: list.preview };
    return { heads, told: { rows: list.total, withheld: list.withheld ?? 0 } };
  } catch (error) {
    return { heads: null, told: { failure: failureOf(error) } };
  }
}

/**
 * The three counts, one request after the other, so that a large table is not worked through three times at once. A
 * release that is not there is not asked for. Each count is put as soon as it is known.
 */
async function readCounts(core: CoreClient, site: string, signal: AbortSignal, put: (part: Partial<Counts>) => void) {
  const live = await count(core, site, 'live', signal);
  const preview = await count(core, site, 'preview', signal);
  const heads = live.heads ?? preview.heads;
  put({ heads, live: heads?.live === null ? null : live.told, preview: heads?.preview === null ? null : preview.told });
  const hasBoth = heads === null || (heads.live !== null && heads.preview !== null);
  put({ changes: hasBoth ? (await count(core, site, 'changes', signal)).told : null });
}

export function useCounts(core: CoreClient, site: string, version: number): Counts {
  const [counts, setCounts] = useState(NO_COUNTS);
  useEffect(() => {
    const control = new AbortController();
    const put = (part: Partial<Counts>) => control.signal.aborted || setCounts((now) => ({ ...now, ...part }));
    void readCounts(core, site, control.signal, put);
    return () => control.abort();
  }, [core, site, version]);
  return counts;
}

const NO_RELEASE: CheckPage = { told: null, channel: null, rows: [], total: 0, cursor: null };

const isNoRelease = (error: unknown): boolean => failureOf(error).code === 'REDIRECTS_NO_RELEASE';

/** The source against the pages of the preview, or of live when there is no preview. */
export function useCheck(core: CoreClient, site: string, version: number): Paged<RedirectProblem, CheckPage> {
  const read = useMemo(() => {
    let chosen: Channel = 'preview';
    const page = async (channel: Channel, cursor: string | undefined, signal: AbortSignal): Promise<CheckPage> => {
      const told = await core.redirectsCheck(site, channel, cursor, signal);
      return { told, channel, rows: told.problems, total: told.total, cursor: told.cursor };
    };
    return async (cursor: string | undefined, signal: AbortSignal): Promise<CheckPage> => {
      if (cursor !== undefined) return page(chosen, cursor, signal);
      for (const channel of ['preview', 'live'] as const) {
        chosen = channel;
        const told = await page(channel, undefined, signal).catch((error: unknown) => {
          if (isNoRelease(error)) return null;
          throw error;
        });
        if (told !== null) return told;
      }
      return NO_RELEASE;
    };
  }, [core, site]);
  return usePaged<RedirectProblem, CheckPage>(read, version);
}

export function useRows(core: CoreClient, site: string, { view, find }: RowsQuery, version: number) {
  const read = useMemo(() => {
    const query = { channel: view, ...(find === '' ? {} : { find }) };
    return (cursor: string | undefined, signal: AbortSignal) =>
      core.redirectsList(site, { ...query, ...(cursor ? { cursor } : {}) }, signal);
  }, [core, site, view, find]);
  return usePaged<AnyRow, RedirectList>(read, version);
}
