// Extra pages belong to one particular first answer, even when the same query is read twice.
import { useEffect, useRef, useState } from 'react';

import { type Failure, failureOf } from '../media/use-answer';

export interface Page<R> {
  rows: R[];
  total: number;
  cursor: string | null;
}

export interface Result<T> {
  answer: T | null;
  failure: Failure | null;
}

export async function result<T>(request: Promise<T>): Promise<Result<T>> {
  try {
    return { answer: await request, failure: null };
  } catch (error) {
    return { answer: null, failure: failureOf(error) };
  }
}

export type Paged<R, P extends Page<R>> = ReturnType<typeof usePaged<R, P>>;

interface Continuation<R, P> {
  first: P;
  rows: R[];
  cursor: string | null;
  failure: Failure | null;
}

/** The cursor and every row already shown belong to the same first page. */
export async function continuePage<R, P extends Page<R>>(
  first: P,
  rows: R[],
  cursor: string,
  request: Promise<P>,
  signal: AbortSignal,
  matches: (first: P, next: P) => boolean,
): Promise<Continuation<R, P> | 'restart' | null> {
  const { answer, failure } = await result(request);
  if (signal.aborted) return null;
  if (failure?.code === 'CURSOR_STALE' || (answer && !matches(first, answer))) return 'restart';
  if (!answer) return { first, rows, cursor, failure };
  return { first, rows: [...rows, ...answer.rows], cursor: answer.cursor, failure: null };
}

export function usePaged<R, P extends Page<R>>(
  start: Result<P> | undefined,
  refreshing: boolean,
  read: (first: P, cursor: string, signal: AbortSignal) => Promise<P>,
  matches: (first: P, next: P) => boolean,
  restart: () => void,
) {
  const isReading = refreshing || !start;
  const first = start?.answer ?? null;
  const [extra, setExtra] = useState<Continuation<R, P> | null>(null);
  const [adding, setAdding] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const stale = useRef<P | null>(null);
  const [restarted, setRestarted] = useState<P | null>(null);
  const shown = extra?.first === first ? extra : null;
  const rows = shown?.rows ?? first?.rows ?? [];
  const cursor = shown ? shown.cursor : first?.cursor;
  useEffect(() => {
    setAdding(false);
    if (!isReading || !first) {
      setRestarted(stale.current && stale.current !== first ? first : null);
      stale.current = null;
    }
    return () => pending.current?.abort();
  }, [first, isReading]);

  async function more() {
    if (!first || !cursor || adding || isReading) return;
    const control = new AbortController();
    pending.current = control;
    setAdding(true);
    const request = read(first, cursor, control.signal);
    const next = await continuePage(first, rows, cursor, request, control.signal, matches);
    if (next === null || control.signal.aborted) return;
    setAdding(false);
    if (next === 'restart') {
      stale.current = first;
      return restart();
    }
    setExtra(next);
  }

  return {
    first,
    rows,
    total: first?.total ?? 0,
    hasMore: Boolean(cursor),
    isReading,
    isAdding: isReading || adding,
    failure: start?.failure ?? null,
    addFailure: shown?.failure ?? null,
    wasRestarted: first !== null && first === restarted,
    more,
  };
}
