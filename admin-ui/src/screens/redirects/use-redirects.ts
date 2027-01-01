// Publish one consistent reading. A new filter only needs rows, and a new address only needs Try,
// unless a release changed. In that case read the whole screen again, at most twice.
import { useEffect, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type {
  AddressAnswer,
  RedirectChange,
  RedirectCheck,
  RedirectList,
  RedirectProblem,
  RedirectRow,
  RowsView,
} from '../../api/redirects-types';
import { failureOf } from '../media/use-answer';
import { type Page, type Result, result, usePaged } from './use-paged';
import type { Counts, Heads } from './words';

type Channel = 'live' | 'preview';
export type CheckPage = Page<RedirectProblem> & { told: RedirectCheck | null; channel: Channel | null };
export type AnyRow = RedirectRow | RedirectChange;
export type Tried = Record<Channel, AddressAnswer | null> & { path: string };
export type Submission = { path: string | null; problem: string | null };
export type RowsQuery = { view: RowsView; find: string };

interface Question extends RowsQuery {
  automatic: boolean;
  version: number;
  sent: Submission;
}

interface Reading {
  question: Question;
  counts: Counts;
  rows: Result<RedirectList>;
  check: Result<CheckPage>;
  tried: Result<Tried | null>;
}

const EMPTY: Counts = { heads: null, live: null, preview: null, changes: null };
const sameRows = (a: RowsQuery, b: RowsQuery) => a.view === b.view && a.find === b.find;

export function rowsFor(reading: Reading | null, question: RowsQuery) {
  return reading && sameRows(reading.question, question) ? reading.rows : undefined;
}

function missing(heads: Heads | null, channel: RowsView) {
  if (channel === 'changes') return heads?.live === null || heads?.preview === null;
  return heads?.[channel] === null;
}

function sameHeads(a: Heads | null, b: Heads | null) {
  return !a || !b || (a.live === b.live && a.preview === b.preview);
}

function compatible({ counts, rows, check, tried }: Reading) {
  const answer = tried.answer;
  const pair = answer && { live: answer.live?.release ?? null, preview: answer.preview?.release ?? null };
  const heads = counts.heads ?? rows.answer ?? pair;
  if (!sameHeads(heads, rows.answer) || !sameHeads(heads, pair)) return false;
  if (!heads || !check.answer) return true;
  const { channel, told } = check.answer;
  if (channel === null) return heads.live === null && heads.preview === null;
  return heads[channel] === told?.release && (channel === 'preview' || heads.preview === null);
}

async function optional<T>(request: Promise<T>) {
  try {
    return await request;
  } catch (error) {
    if (failureOf(error).code === 'REDIRECTS_NO_RELEASE') return null;
    throw error;
  }
}

function readers(core: CoreClient, site: string, { view, find, sent }: Question) {
  async function address(channel: Channel, path: string) {
    const batch = await optional(core.redirectsTry(site, channel, [path]));
    return batch?.answers[0] ?? null;
  }

  async function tryBoth() {
    const { path } = sent;
    if (path === null) return null;
    const [live, preview] = await Promise.all([address('live', path), address('preview', path)]);
    return { path, live, preview };
  }

  async function check(
    signal: AbortSignal,
    heads: Heads | null,
    cursor?: string,
    only?: Channel | null,
  ): Promise<CheckPage> {
    for (const channel of ['preview', 'live'] as const) {
      if (only ? channel !== only : missing(heads, channel)) continue;
      const request = core.redirectsCheck(site, channel, cursor, signal);
      const told = await (cursor ? request : optional(request));
      signal.throwIfAborted();
      if (told) return { told, channel, rows: told.problems, total: told.total, cursor: told.cursor };
    }
    return { told: null, channel: null, rows: [], total: 0, cursor: null };
  }

  function list(signal: AbortSignal, cursor?: string) {
    return core.redirectsList(site, { channel: view, find: find || undefined, cursor }, signal);
  }

  // Reuse the displayed unfiltered page. Read the remaining counts in turn, skipping missing releases.
  async function totals(rows: Result<RedirectList>, signal: AbortSignal) {
    const first = rows.answer;
    const counts: Counts = { ...EMPTY, heads: first && { live: first.live, preview: first.preview } };
    for (const channel of ['live', 'preview', 'changes'] as const) {
      signal.throwIfAborted();
      const { heads } = counts;
      if (missing(heads, channel)) continue;
      const reuse = channel === view && !find;
      const part = reuse ? rows : await result(core.redirectsList(site, { channel, limit: 1 }, signal));
      signal.throwIfAborted();
      const page = part.answer;
      if (!sameHeads(heads, page)) return null;
      if (page) {
        counts.heads = { live: page.live, preview: page.preview };
        counts[channel] = { rows: page.total, withheld: page.withheld };
      } else if (part.failure) counts[channel] = { failure: part.failure };
    }
    return counts;
  }

  return { list, totals, check, tryBoth };
}

export async function readScreen(
  core: CoreClient,
  site: string,
  question: Question,
  before: Reading | null,
  signal: AbortSignal,
  early: (answer: Result<Tried | null>) => void,
) {
  let read = readers(core, site, question);
  for (let attempt = 0; attempt <= 2; attempt++) {
    const reuse = attempt === 0 && before?.question.version === question.version ? before : null;
    const previous = rowsFor(reuse, question);
    const lookup = reuse?.question.sent === question.sent ? Promise.resolve(reuse.tried) : result(read.tryBoth());
    if (!before && !attempt) void lookup.then((value) => !signal.aborted && early(value));
    let rows = previous ?? (await result(read.list(signal)));
    signal.throwIfAborted();
    if (question.automatic && rows.answer) {
      const view = rows.answer.preview === null && rows.answer.live ? 'live' : 'preview';
      if (question.view !== view) {
        question = { ...question, view };
        read = readers(core, site, question);
        rows = await result(read.list(signal));
        signal.throwIfAborted();
      }
    }
    const [counts, check, tried] = await Promise.all([
      reuse?.counts ?? read.totals(rows, signal),
      reuse?.check ?? result(read.check(signal, rows.answer)),
      lookup,
    ]);
    signal.throwIfAborted();
    if (!counts) continue;
    const next = { question, counts, rows, check, tried };
    if (compatible(next)) return next;
  }
  throw new Error('The releases keep changing. Read again to refresh the results.');
}

export function useRedirects(core: CoreClient, site: string, input: Question, typed: string, again: () => void) {
  const [reading, setReading] = useState<Reading | null>(null);
  const [early, setEarly] = useState<{ sent: Submission; value: Reading['tried'] }>();
  const [error, setError] = useState('');
  const { version, automatic, find, sent } = input;
  const view = automatic && reading ? reading.question.view : input.view;
  const question = { ...input, view };
  useEffect(() => {
    const control = new AbortController();
    setError('');
    setEarly(undefined);
    const show = (value: Reading['tried']) => setEarly({ sent, value });
    readScreen(core, site, question, reading, control.signal, show).then(
      (next) => !control.signal.aborted && setReading(next),
      (error: unknown) => !control.signal.aborted && setError(failureOf(error).message),
    );
    return () => control.abort();
  }, [core, site, version, automatic, view, find, sent]);

  const read = readers(core, site, question);
  const refreshing = !error && reading?.question.version !== version;
  const failed = error ? { failure: { code: 'RELEASE_CHANGED', message: error }, answer: null } : undefined;
  const current = typed === find ? (rowsFor(reading, question) ?? failed) : undefined;
  const rows = usePaged<AnyRow, RedirectList>(
    current,
    refreshing || !current,
    (_, cursor, signal) => read.list(signal, cursor),
    sameHeads,
    again,
  );
  const check = usePaged<RedirectProblem, CheckPage>(
    reading?.check ?? failed,
    refreshing,
    (first, cursor, signal) => read.check(signal, null, cursor, first.channel),
    (first, next) => first.told?.release === next.told?.release,
    again,
  );
  const pending = failed ?? (early?.sent === sent ? early.value : undefined);
  const tried = reading?.question.sent === sent ? reading.tried : pending;
  return { query: { view, find }, counts: reading?.counts ?? EMPTY, check, rows, tried, error };
}
