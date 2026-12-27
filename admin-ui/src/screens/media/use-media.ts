// What the Media screen shows: a page of pictures by folder, tag and text, the folders and the tags in use, and what
// the account may do. A search waits for a pause in typing; an answer that is no longer asked for is dropped.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../../api/api-error';
import type { CoreClient } from '../../api/core';
import type { MediaList, MediaOrder, MediaQuery, MediaTags } from '../../api/media-types';

export interface MediaFilter {
  /** '' for every folder. */
  folder: string;
  tag: string;
  text: string;
  /** Only pictures without an alt text. */
  withoutAlt: boolean;
  /** The trash instead of the catalog. */
  isTrash: boolean;
}

export const NO_FILTER: MediaFilter = { folder: '', tag: '', text: '', withoutAlt: false, isTrash: false };

export interface Failure {
  code: string;
  message: string;
}

export const failureOf = (error: unknown): Failure => ({
  code: error instanceof ApiError ? error.code : 'ERROR',
  message: error instanceof Error ? error.message : String(error),
});

const PAGE = 50;
/** The most a list answers at once. */
const LIMIT_MAX = 200;
const TYPING_MS = 250;

function queryOf({ folder, tag, text, withoutAlt, isTrash }: MediaFilter): MediaQuery {
  const query = text.trim();
  return {
    ...(folder ? { folder } : {}),
    ...(tag ? { tags: [tag] } : {}),
    ...(query ? { query } : {}),
    ...(withoutAlt ? { withoutAlt } : {}),
    ...(isTrash ? { trashed: true } : {}),
  };
}

export interface MediaState {
  list: MediaList | null;
  /** The filter the list answers, whatever the filter is now; null before the first answer. */
  answered: MediaFilter | null;
  failure: Failure | null;
  isLoading: boolean;
}

/** The pictures that fit the filter; `refresh` reads the shown ones again, `more` adds the next page. */
export function useMediaList(core: CoreClient, site: string, filter: MediaFilter, order: MediaOrder) {
  const [state, setState] = useState<MediaState>({ list: null, answered: null, failure: null, isLoading: true });
  const asked = useRef(0);
  const shown = useRef<MediaList | null>(null);
  const query = useMemo(() => queryOf(filter), [filter]);

  const read = useCallback(
    async (more: MediaQuery, join: (answer: MediaList) => MediaList) => {
      const turn = ++asked.current;
      setState((now) => ({ ...now, isLoading: true }));
      try {
        const list = join(await core.mediaList(site, { ...query, order, ...more }));
        if (turn !== asked.current) return;
        shown.current = list;
        setState({ list, answered: filter, failure: null, isLoading: false });
      } catch (error) {
        if (turn === asked.current) setState((now) => ({ ...now, failure: failureOf(error), isLoading: false }));
      }
    },
    [core, site, filter, query, order],
  );

  // Another question: an answer on its way and the place in the old list are of no use any more.
  useEffect(() => {
    asked.current += 1;
    const before = shown.current;
    if (before === null) return;
    shown.current = { ...before, cursor: null };
    setState((now) => ({ ...now, list: shown.current, isLoading: true }));
  }, [read]);

  useEffect(() => {
    const timer = window.setTimeout(() => void read({ limit: PAGE }, (list) => list), query.query ? TYPING_MS : 0);
    return () => window.clearTimeout(timer);
  }, [read, query]);

  const refresh = useCallback(() => {
    const limit = Math.min(LIMIT_MAX, Math.max(PAGE, shown.current?.items.length ?? 0));
    return read({ limit }, (list) => list);
  }, [read]);
  const more = () => {
    const before = shown.current;
    if (!before?.cursor) return;
    const known = new Set(before.items.map(({ id }) => id));
    // An item renamed between two pages can come twice.
    const join = (next: MediaList) => ({
      ...next,
      items: [...before.items, ...next.items.filter(({ id }) => !known.has(id))],
    });
    void read({ limit: PAGE, cursor: before.cursor }, join);
  };
  return { ...state, refresh, more };
}

/** Whether a filter keeps every picture. */
export const isWhole = (filter: MediaFilter): boolean => Object.keys(queryOf(filter)).length === 0;

/** The tags in use, read again when `version` changes. Without them the list still works. */
export function useMediaTags(core: CoreClient, site: string, version: number): MediaTags['tags'] {
  const [tags, setTags] = useState<MediaTags['tags']>([]);
  useEffect(() => {
    let isCurrent = true;
    core.mediaTags(site).then(
      (answer) => isCurrent && setTags(answer.tags),
      () => {},
    );
    return () => void (isCurrent = false);
  }, [core, site, version]);
  return tags;
}

/** How many pictures are in the trash, asked again when `version` changes; null until the first answer. */
export function useTrashCount(core: CoreClient, site: string, version: number): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let isCurrent = true;
    core.mediaList(site, { trashed: true, limit: 1 }).then(
      ({ total }) => isCurrent && setCount(total),
      () => isCurrent && setCount((known) => known ?? 0), // The list still works without it.
    );
    return () => void (isCurrent = false);
  }, [core, site, version]);
  return count;
}

/** Whether the account may change pictures here; null while it is not known, also when it cannot be asked. The server checks every change itself. */
export function useMayWrite(core: CoreClient, site: string): boolean | null {
  const [may, setMay] = useState<boolean | null>(null);
  useEffect(() => {
    let isCurrent = true;
    core.access(site).then(
      ({ actions }) => isCurrent && setMay(actions['media.write'] === true),
      () => {}, // Not known is no right.
    );
    return () => void (isCurrent = false);
  }, [core, site]);
  return may;
}
