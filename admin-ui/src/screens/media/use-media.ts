// What the Media screen shows: a page of pictures by folder, tag and text, the folders and the tags in use, and what
// the account may do. A search waits for a pause in typing; an answer that is no longer asked for is dropped.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaList, MediaOrder, MediaQuery, MediaTags } from '../../api/media-types';
import { type Asked, type Failure, failureOf, useAnswer } from './use-answer';

export interface MediaFilter {
  /** '' for every folder. */
  folder: string;
  /** '' for every kind. */
  kind: string;
  tag: string;
  text: string;
  /** Only pictures without an alt text. */
  withoutAlt: boolean;
  /** The trash instead of the catalog. */
  isTrash: boolean;
  /** Only items on no page: another question of the server (use-no-page.ts), which the list knows nothing of. */
  onNoPage: boolean;
}

export const NO_FILTER: MediaFilter = {
  folder: '',
  kind: '',
  tag: '',
  text: '',
  withoutAlt: false,
  isTrash: false,
  onNoPage: false,
};

const PAGE = 50;
/** The most a list answers at once. */
const LIMIT_MAX = 200;
const TYPING_MS = 250;

function queryOf({ folder, kind, tag, text, withoutAlt, isTrash }: MediaFilter): MediaQuery {
  const query = text.trim();
  return {
    ...(folder ? { folder } : {}),
    ...(kind ? { kind } : {}),
    ...(tag ? { tags: [tag] } : {}),
    ...(query ? { query } : {}),
    ...(withoutAlt ? { withoutAlt } : {}),
    ...(isTrash ? { trashed: true } : {}),
  };
}

export interface MediaState {
  /** Null before the first answer, and while the trash is asked for in place of the catalog or the reverse. */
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
    setState((now) => ({ ...now, list: shown.current, failure: null, isLoading: true }));
  }, [read]);

  useEffect(() => {
    const timer = window.setTimeout(() => void read({ limit: PAGE }, (list) => list), query.query ? TYPING_MS : 0);
    return () => window.clearTimeout(timer);
  }, [read, query]);

  const refresh = useCallback(() => {
    const limit = Math.min(LIMIT_MAX, Math.max(PAGE, shown.current?.items.length ?? 0));
    return read({ limit }, (list) => list);
  }, [read]);
  // While another filter is asked for the old list stays, but never one of the catalog for the trash or the reverse.
  const isOfThisList = state.answered?.isTrash === filter.isTrash;
  const more = () => {
    const before = shown.current;
    if (!isOfThisList || !before?.cursor) return;
    const known = new Set(before.items.map(({ id }) => id));
    // An item renamed between two pages can come twice.
    const join = (next: MediaList) => ({
      ...next,
      items: [...before.items, ...next.items.filter(({ id }) => !known.has(id))],
    });
    void read({ limit: PAGE, cursor: before.cursor }, join);
  };
  return { ...state, list: isOfThisList ? state.list : null, refresh, more };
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

/** How many pictures are in the trash, asked again when `version` changes. */
export function useTrashCount(core: CoreClient, site: string, version: number): Asked<number> {
  const question = useMemo(
    () => async () => (await core.mediaList(site, { trashed: true, limit: 1 })).total,
    [core, site, version], // eslint-disable-line react-hooks/exhaustive-deps
  );
  return useAnswer(question);
}

export interface MediaRights {
  /** Not known is no right. The server checks every change itself. */
  mayWrite: boolean;
  /** Whether the account may see on which pages items stand; null while it is not known, also when it cannot be asked. */
  maySeePages: boolean | null;
  isAsking: boolean;
}

/** What the account may do here. */
export function useMediaRights(core: CoreClient, site: string): MediaRights {
  const question = useMemo(() => () => core.access(site), [core, site]);
  const { answer, failure } = useAnswer(question);
  const may = (action: string) => answer?.actions[action] === true;
  return {
    mayWrite: may('media.write'),
    maySeePages: answer === null ? null : may('media.read') && may('read'),
    isAsking: answer === null && failure === null,
  };
}
