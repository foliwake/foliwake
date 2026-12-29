// The files that stand on no page, as one reading of the server at one moment, and their place in the address. After a
// change in Media, and when a preview or a publication has changed the pages, they are asked for anew; until the new
// answer is there, the old one is not shown.
import { useEffect, useMemo, useRef } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaOnNoPage, NoPageRow } from '../../api/media-types';
import type { Job } from '../../api/types';
import { useApp } from '../../app-context';
import { type NoPageRoute, noPageQuery } from '../../no-page-route';
import { useOperations } from '../../operations';
import { mediaHash } from '../../routes';
import { isPicture } from './file-kind';
import { apart } from './no-page-words';
import { type Asked, useAnswer } from './use-answer';
import { type MediaFilter, NO_FILTER } from './use-media';
import type { Listing } from './viewer/use-shown';

export interface Reading {
  told: MediaOnNoPage;
  /** When the answer came, in milliseconds. */
  at: number;
  older: NoPageRow[];
  newer: NoPageRow[];
}

function readingOf(told: MediaOnNoPage): Reading {
  const at = Date.now();
  return { told, at, ...apart(told.items, at) };
}

/** Whether a job has changed the pages of the site: its release is there, or it has ended. */
const isDone = (job: Job): boolean => job.state !== 'running' || Boolean(job.delivery?.committedAt);

/** Another text after each preview or publication of this dashboard. */
function usePagesChanged(site: string): string {
  const { jobs } = useOperations(site);
  const done = jobs.filter((job) => job.kind !== 'sync' && isDone(job));
  return done.map(({ id }) => id).join(' ');
}

/** `isWanted`: false asks nothing. `version`: another number after each change in Media. */
export function useNoPage(
  core: CoreClient,
  site: string,
  { folder, kind, tag }: NoPageRoute,
  isWanted: boolean,
  version: number,
): Asked<Reading> {
  const pages = usePagesChanged(site);
  const question = useMemo(() => {
    if (!isWanted) return null;
    const query = { ...(folder ? { folder } : {}), ...(kind ? { kind } : {}), ...(tag ? { tags: [tag] } : {}) };
    return async () => readingOf(await core.mediaOnNoPage(site, query));
  }, [core, site, folder, kind, tag, isWanted, version, pages]); // eslint-disable-line react-hooks/exhaustive-deps
  return useAnswer(question);
}

/** The pictures of the list, for the viewer to walk through in the order they are shown. */
export function noPageListing(reading: Reading | null): Listing {
  const items = [...(reading?.older ?? []), ...(reading?.newer ?? [])].filter(isPicture);
  return { items, total: items.length, more: null, cursor: null };
}

/** The list as the address names it; null while it is not asked for. */
export const noPageOf = ({ onNoPage, folder, kind, tag }: MediaFilter): NoPageRoute | null =>
  onNoPage ? { folder, kind, tag } : null;

export const filterOf = (route: NoPageRoute | null): MediaFilter =>
  route === null ? NO_FILTER : { ...NO_FILTER, ...route, onNoPage: true };

const textOf = (route: NoPageRoute | null): string | null => (route === null ? null : noPageQuery(route));

/**
 * Keeps the address in step with the filter. An address that asks for a list is followed; one that names none, as a
 * link to an item or to Media, gets the list that is on the screen. Whoever may not see the pages of the site gets the
 * list of all its files, also from a shared address.
 */
export function useNoPageAddress(
  { site, open, asked }: { site: string; open: string | null; asked: NoPageRoute | null },
  maySeePages: boolean | null,
  filter: MediaFilter,
  setFilter: (filter: MediaFilter) => void,
): void {
  const { navigate } = useApp();
  const shown = noPageOf(filter);
  const [askedText, shownText] = [textOf(asked), textOf(shown)];
  const followed = useRef(askedText);
  useEffect(() => {
    const isOther = askedText !== followed.current;
    followed.current = askedText;
    if (askedText === shownText) return;
    if (isOther && askedText !== null) return setFilter(filterOf(asked));
    navigate(mediaHash(site, open, shown), { replace: true });
  }, [site, open, askedText, shownText]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (maySeePages === false && filter.onNoPage) setFilter({ ...filter, onNoPage: false });
  }, [maySeePages, filter, setFilter]);
}
