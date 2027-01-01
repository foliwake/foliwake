// A long list of the server, read a page at a time: the first page when the question is asked, the next on demand.
// While it is asked again, or another question takes its place, what was read stays on the screen until the new answer
// is there. A question that is passed over is cancelled. When the list changed on the server between two pages, it is
// read again from the start, and that is said.
import { useCallback, useEffect, useRef, useState } from 'react';

import { type Failure, failureOf } from '../media/use-answer';

export interface Page<R> {
  rows: R[];
  total: number;
  cursor: string | null;
}

/** Reads the first page, or the page at `cursor`. Memoized by what it asks: another function is another list. */
export type Read<P> = (cursor: string | undefined, signal: AbortSignal) => Promise<P>;

export interface Paged<R, P extends Page<R>> {
  /** The first page, with what it says of the whole list; null before the first answer, and after a failure. */
  first: P | null;
  rows: R[];
  total: number;
  hasMore: boolean;
  /** The list is asked for, and what is shown may be of the question before. */
  isReading: boolean;
  isAdding: boolean;
  /** Why there is no list. */
  failure: Failure | null;
  /** Why the next part did not come; the parts before it stay. */
  addFailure: Failure | null;
  /** The list changed while it was read, and was read again from the start. */
  wasRestarted: boolean;
  more: () => void;
}

interface Settled<R, P> {
  first: P | null;
  rows: R[];
  cursor: string | null;
  failure: Failure | null;
  addFailure: Failure | null;
  wasRestarted: boolean;
}

const isStale = (failure: Failure): boolean => failure.code === 'CURSOR_STALE';

function opened<R, P extends Page<R>>(first: P, wasRestarted: boolean): Settled<R, P> {
  return { first, rows: first.rows, cursor: first.cursor, failure: null, addFailure: null, wasRestarted };
}

function failed<R, P>(error: unknown): Settled<R, P> {
  const failure = failureOf(error);
  return { first: null, rows: [], cursor: null, failure, addFailure: null, wasRestarted: false };
}

function added<R, P extends Page<R>>(before: Settled<R, P>, page: P): Settled<R, P> {
  return { ...before, rows: [...before.rows, ...page.rows], cursor: page.cursor, addFailure: null };
}

/** `version`: another number asks the same again. */
export function usePaged<R, P extends Page<R>>(read: Read<P> | null, version = 0): Paged<R, P> {
  const [settled, setSettled] = useState<Settled<R, P> | null>(null);
  const [restarts, setRestarts] = useState(0);
  const [isReading, setIsReading] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const asked = useRef<AbortController | null>(null);
  const isRestart = useRef(false);
  useEffect(() => {
    if (read === null) return;
    const control = new AbortController();
    asked.current = control;
    const wasRestarted = isRestart.current;
    isRestart.current = false;
    const settle = (next: Settled<R, P>) => {
      if (control.signal.aborted) return;
      setSettled(next);
      setIsReading(false);
    };
    setIsReading(true);
    setIsAdding(false);
    read(undefined, control.signal).then(
      (first) => settle(opened(first, wasRestarted)),
      (error: unknown) => settle(failed(error)),
    );
    return () => control.abort();
  }, [read, version, restarts]);
  const more = useCallback(() => {
    const control = asked.current;
    if (read === null || control === null || settled === null || settled.cursor === null || isAdding) return;
    setIsAdding(true);
    const restart = () => {
      isRestart.current = true;
      setRestarts((now) => now + 1);
    };
    const refused = (error: unknown) => {
      const addFailure = failureOf(error);
      return isStale(addFailure) ? restart() : setSettled({ ...settled, addFailure });
    };
    read(settled.cursor, control.signal)
      .then((page) => control.signal.aborted || setSettled(added(settled, page)))
      .catch((error: unknown) => control.signal.aborted || refused(error))
      .finally(() => control.signal.aborted || setIsAdding(false));
  }, [read, settled, isAdding]);
  const shown = read === null ? null : settled;
  return {
    first: shown?.first ?? null,
    rows: shown?.rows ?? [],
    total: shown?.first?.total ?? 0,
    hasMore: (shown?.cursor ?? null) !== null,
    isReading: read !== null && isReading,
    isAdding,
    failure: shown?.failure ?? null,
    addFailure: shown?.addFailure ?? null,
    wasRestarted: shown?.wasRestarted ?? false,
    more,
  };
}
