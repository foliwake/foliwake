// The files that stand on no page, as one reading of the server at one moment, and their place in the address. When
// they are asked for anew (use-media-data.ts), the old answer is not shown any more.
import { type Dispatch, type SetStateAction, useEffect, useMemo, useRef } from 'react';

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

/** Calls `onChange` when a preview or a publication of this dashboard that was seen running has changed the pages. */
export function useWhenPagesChange(site: string, onChange: () => void): void {
  const { jobs } = useOperations(site);
  const running = useRef(new Set<string>());
  useEffect(() => {
    const ofPages = jobs.filter(({ kind }) => kind !== 'sync');
    const changed = ofPages.filter((job) => isDone(job) && running.current.has(job.id));
    running.current = new Set(ofPages.filter((job) => !isDone(job)).map(({ id }) => id));
    if (changed.length > 0) onChange();
  }, [jobs]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** `isWanted`: false asks nothing. `version`: another number when all is to be read again. */
export function useNoPage(
  core: CoreClient,
  site: string,
  { folder, kind, tag }: NoPageRoute,
  isWanted: boolean,
  version: number,
): Asked<Reading> {
  const question = useMemo(() => {
    if (!isWanted) return null;
    const query = { ...(folder ? { folder } : {}), ...(kind ? { kind } : {}), ...(tag ? { tags: [tag] } : {}) };
    return async () => readingOf(await core.mediaOnNoPage(site, query));
  }, [core, site, folder, kind, tag, isWanted, version]); // eslint-disable-line react-hooks/exhaustive-deps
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
 * Keeps the address and the filter in step. An address that changes is followed, also one without this list: Back shows
 * what was there, and no older entry of the history is written over. A filter that a person changes is written into the
 * entry they are at. Whoever may not see the pages of the site gets the list of all its files, also from a shared
 * address.
 */
export function useNoPageAddress(
  { site, open, asked }: { site: string; open: string | null; asked: NoPageRoute | null },
  maySeePages: boolean | null,
  filter: MediaFilter,
  setFilter: Dispatch<SetStateAction<MediaFilter>>,
): void {
  const { navigate } = useApp();
  const shown = noPageOf(filter);
  const [askedText, shownText] = [textOf(asked), textOf(shown)];
  const followed = useRef(askedText);
  useEffect(() => {
    const isOther = askedText !== followed.current;
    followed.current = askedText;
    if (askedText === shownText) return;
    if (!isOther) return navigate(mediaHash(site, open, shown), { replace: true });
    setFilter((now) => (asked === null ? { ...now, onNoPage: false } : filterOf(asked)));
  }, [site, open, askedText, shownText]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (maySeePages === false && filter.onNoPage) setFilter((now) => ({ ...now, onNoPage: false }));
  }, [maySeePages, filter, setFilter]);
}
