// What the Redirects screen reads: on opening the rows of the preview and how many rows live and the changes have, one
// request after the other, so that a large table is not worked through three times at once; then the check of the
// source, and the list that is shown. "Read again" asks all of it anew.
import { useCallback, useEffect, useMemo, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type {
  RedirectChange,
  RedirectCheck,
  RedirectList,
  RedirectProblem,
  RedirectRow,
  RowsView,
} from '../../api/redirects-types';
import { type Asked, useAnswer } from '../media/use-answer';
import { useWhenPagesChange } from '../media/use-no-page';
import { type Page, type Paged, usePaged } from './use-paged';
import type { Counts, Heads } from './words';

export interface Opening {
  heads: Heads;
  counts: Counts;
  /** The first rows of the preview. */
  first: RedirectList;
  /** When the answer came, in milliseconds. */
  at: number;
}

async function open(core: CoreClient, site: string): Promise<Opening> {
  const first = await core.redirectsList(site, { channel: 'preview' });
  const heads = { live: first.live, preview: first.preview };
  const count = async (channel: RowsView) => (await core.redirectsList(site, { channel, limit: 1 })).total;
  const live = heads.live === null ? 0 : await count('live');
  const changes = heads.live === null || heads.preview === null ? null : await count('changes');
  return { heads, counts: { live, preview: first.total, changes }, first, at: Date.now() };
}

/** A page of the check: its problems as the rows, and the whole answer for what it says of the table. */
export type CheckPage = Page<RedirectProblem> & { told: RedirectCheck };
export type AnyRow = RedirectRow | RedirectChange;

/** The release the source is checked against: the preview, else live; null: there is none. */
export const checkedChannel = (heads: Heads | undefined): 'live' | 'preview' | null => {
  if (!heads) return null;
  if (heads.preview !== null) return 'preview';
  return heads.live === null ? null : 'live';
};

export interface RowsQuery {
  view: RowsView;
  find: string;
}

export interface Redirects {
  opening: Asked<Opening>;
  channel: 'live' | 'preview' | null;
  check: Paged<RedirectProblem, CheckPage>;
  rows: Paged<AnyRow, RedirectList>;
  again: () => void;
}

function useCheck(core: CoreClient, site: string, channel: 'live' | 'preview' | null, version: number) {
  const read = useMemo(() => {
    if (channel === null) return null;
    return async (cursor?: string): Promise<CheckPage> => {
      const told = await core.redirectsCheck(site, channel, cursor);
      return { told, rows: told.problems, total: told.total, cursor: told.cursor };
    };
  }, [core, site, channel, version]); // eslint-disable-line react-hooks/exhaustive-deps
  return usePaged<RedirectProblem, CheckPage>(read);
}

function useRows(core: CoreClient, site: string, { view, find }: RowsQuery, opening: Opening | null) {
  const read = useMemo(() => {
    if (opening === null) return null;
    const query = { channel: view, ...(find === '' ? {} : { find }) };
    return (cursor?: string) => core.redirectsList(site, { ...query, ...(cursor ? { cursor } : {}) });
  }, [core, site, view, find, opening]);
  const isOpened = view === 'preview' && find === '';
  return usePaged<AnyRow, RedirectList>(read, isOpened ? (opening?.first ?? null) : null);
}

const isOther = (list: RedirectList, { live, preview }: Heads): boolean =>
  list.live !== live || list.preview !== preview;

export function useRedirects(core: CoreClient, site: string, query: RowsQuery): Redirects {
  const [version, setVersion] = useState(0);
  const again = useCallback(() => setVersion((now) => now + 1), []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const question = useMemo(() => () => open(core, site), [core, site, version]);
  const opening = useAnswer(question);
  const channel = checkedChannel(opening.answer?.heads);
  const check = useCheck(core, site, channel, version);
  const rows = useRows(core, site, query, opening.answer);
  useWhenPagesChange(site, again);
  // Another release is live or in the preview than when the counts were read: all of it is read again.
  const moved = opening.answer !== null && rows.first !== null && isOther(rows.first, opening.answer.heads);
  useEffect(() => {
    if (moved) again();
  }, [moved, again]);
  return { opening, channel, check, rows, again };
}
