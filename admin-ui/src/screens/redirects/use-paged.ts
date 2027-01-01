// A long list of the server, read a page at a time: the first page when the question is asked, the next on demand.
// Another question, or the same asked again, drops what was read at once. When the list changed on the server between
// two pages, it is read again from the start, and that is said.
import { useCallback, useEffect, useRef, useState } from 'react';

import { type Failure, failureOf } from '../media/use-answer';

export interface Page<R> {
  rows: R[];
  total: number;
  cursor: string | null;
}

/** Reads the first page, or the page at `cursor`. Memoized by what it asks: another function is another list. */
export type Read<P> = (cursor?: string) => Promise<P>;

export interface Paged<R, P extends Page<R>> {
  /** The first page, with what it says of the whole list; null while it is on its way, and after a failure. */
  first: P | null;
  rows: R[];
  total: number;
  hasMore: boolean;
  isAdding: boolean;
  failure: Failure | null;
  /** The list changed while it was read, and was read again from the start. */
  wasRestarted: boolean;
  more: () => void;
}

interface Held<R, P> {
  read: Read<P>;
  turn: number;
  first: P | null;
  rows: R[];
  cursor: string | null;
  isAdding: boolean;
  failure: Failure | null;
}

const NOTHING = { first: null, rows: [], total: 0, hasMore: false, isAdding: false, failure: null };

const isStale = (failure: Failure): boolean => failure.code === 'CURSOR_STALE';

function opened<R, P extends Page<R>>(read: Read<P>, turn: number, first: P): Held<R, P> {
  return { read, turn, first, rows: first.rows, cursor: first.cursor, isAdding: false, failure: null };
}

function failed<R, P>(read: Read<P>, turn: number, error: unknown): Held<R, P> {
  return { read, turn, first: null, rows: [], cursor: null, isAdding: false, failure: failureOf(error) };
}

/** `seed`: the first page when somebody has read it already, so that it is not asked for twice. */
export function usePaged<R, P extends Page<R>>(read: Read<P> | null, seed: P | null = null): Paged<R, P> {
  const [turn, setTurn] = useState(0);
  const [restartedAt, setRestartedAt] = useState<number | null>(null);
  const [held, setHeld] = useState<Held<R, P> | null>(null);
  const reading = useRef<object | null>(null);
  useEffect(() => {
    if (read === null) return;
    const mine = {};
    reading.current = mine;
    if (seed !== null && turn === 0) return setHeld(opened(read, turn, seed));
    read().then(
      (first) => reading.current === mine && setHeld(opened(read, turn, first)),
      (error: unknown) => reading.current === mine && setHeld(failed(read, turn, error)),
    );
  }, [read, turn]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = held !== null && held.read === read && held.turn === turn ? held : null;
  const more = useCallback(() => {
    if (current === null || current.cursor === null || current.isAdding) return;
    const mine = reading.current;
    setHeld({ ...current, isAdding: true });
    const add = (page: P) => ({ rows: [...current.rows, ...page.rows], cursor: page.cursor });
    current.read(current.cursor).then(
      (page) => reading.current === mine && setHeld({ ...current, ...add(page) }),
      (error: unknown) => {
        if (reading.current !== mine) return;
        const failure = failureOf(error);
        if (!isStale(failure)) return setHeld({ ...current, failure });
        setRestartedAt(current.turn + 1);
        setTurn(current.turn + 1);
      },
    );
  }, [current]);
  if (current === null) return { ...NOTHING, wasRestarted: false, more };
  const { first, rows, cursor, isAdding, failure } = current;
  const wasRestarted = restartedAt === turn;
  return { first, rows, total: first?.total ?? 0, hasMore: cursor !== null, isAdding, failure, wasRestarted, more };
}
