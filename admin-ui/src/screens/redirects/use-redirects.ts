// Opening reads one page and the other counts in turn. A filter owns only its page.
import { useEffect, useMemo, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { RedirectCheck, RedirectList, RedirectProblem, RowsView } from '../../api/redirects-types';
import { failureOf } from '../media/use-answer';
import { type Page, type Result, result, usePaged } from './use-paged';
import type { Counts, Heads } from './words';

type Channel = 'live' | 'preview';
export type CheckPage = Page<RedirectProblem> & { told: RedirectCheck | null; channel: Channel | null };
export type AnyRow = RedirectList['rows'][number];
export type RowsQuery = { view: RowsView; find: string };
type Question = RowsQuery & { automatic: boolean; version: number };
type Listed = { question: Question; rows: Result<RedirectList> };

interface Reading extends Listed {
  counts: Counts;
  check?: Result<CheckPage>;
}

const EMPTY: Counts = { heads: null, live: null, preview: null, changes: null };

export function rowsFor(page: Listed | null, { view, find }: RowsQuery) {
  return page?.question.view === view && page.question.find === find ? page.rows : undefined;
}

function sameHeads(a: Heads | null, b: Heads | null) {
  return !a || !b || (a.live === b.live && a.preview === b.preview);
}

function matchesCheck(heads: Heads | null, check?: CheckPage | null) {
  if (!heads || !check) return true;
  const channel = heads.preview ? 'preview' : heads.live ? 'live' : null;
  return check.channel === channel && (!channel || check.told?.release === heads[channel]);
}

export function compatible(reading: Reading | null, page?: RedirectList | null) {
  if (!reading || !page) return true;
  return sameHeads(reading.counts.heads, page) && matchesCheck(page, reading.check?.answer);
}

async function optional<T>(request: Promise<T>) {
  try {
    return await request;
  } catch (error) {
    if (failureOf(error).code === 'REDIRECTS_NO_RELEASE') return null;
    throw error;
  }
}

export async function tryAddress(core: CoreClient, site: string, path: string) {
  async function address(channel: Channel) {
    const batch = await optional(core.redirectsTry(site, channel, [path]));
    return batch?.answers[0] ?? null;
  }
  const [live, preview] = await Promise.all([address('live'), address('preview')]);
  return { path, live, preview };
}

export function readers(core: CoreClient, site: string) {
  function list({ view, find }: RowsQuery, signal: AbortSignal, cursor?: string) {
    return core.redirectsList(site, { channel: view, find: find || undefined, cursor }, signal);
  }

  async function page(question: Question, signal: AbortSignal): Promise<Listed> {
    const rows = await result(list(question, signal));
    signal.throwIfAborted();
    if (!question.automatic || !rows.answer) return { question, rows };
    const view = rows.answer.preview === null && rows.answer.live ? 'live' : 'preview';
    if (view === question.view) return { question, rows };
    const next: Question = { ...question, view };
    return { question: next, rows: await result(list(next, signal)) };
  }

  async function check(signal: AbortSignal, channels: Channel[], cursor?: string): Promise<CheckPage> {
    for (const channel of channels) {
      const request = core.redirectsCheck(site, channel, cursor, signal);
      const told = await (cursor ? request : optional(request));
      signal.throwIfAborted();
      if (told) return { told, channel, rows: told.problems, total: told.total, cursor: told.cursor };
    }
    return { told: null, channel: null, rows: [], total: 0, cursor: null };
  }

  return { list, page, check };
}

function counted(counts: Counts, channel: RowsView, { answer, failure }: Result<RedirectList>): Counts {
  if (!answer) return { ...counts, [channel]: { failure } };
  const { live, preview, total, withheld } = answer;
  return { ...counts, heads: { live, preview }, [channel]: { rows: total, withheld } };
}

type Show = (reading: Reading) => void;

function missing(heads: Heads | null, channel: RowsView) {
  if (channel === 'changes') return heads?.live === null || heads?.preview === null;
  return heads?.[channel] === null;
}

async function attempt(core: CoreClient, site: string, question: Question, signal: AbortSignal, show?: Show) {
  const read = readers(core, site);
  const first = await read.page(question, signal);
  signal.throwIfAborted();
  const { view, find } = first.question;
  const page = first.rows.answer;
  const initial = { ...EMPTY, heads: page && { live: page.live, preview: page.preview } };
  let counts = find || missing(initial.heads, view) ? initial : counted(initial, view, first.rows);
  let check: Result<CheckPage> | undefined;

  function publish() {
    if (!signal.aborted && matchesCheck(counts.heads, check?.answer)) {
      show?.({ ...first, check, counts: { ...counts, changes: null } });
    }
  }

  async function readCounts() {
    for (const channel of ['live', 'preview', 'changes'] as const) {
      if ((channel === view && !find) || missing(counts.heads, channel)) continue;
      const part = await result(core.redirectsList(site, { channel, limit: 1 }, signal));
      signal.throwIfAborted();
      if (!sameHeads(counts.heads, part.answer)) return false;
      counts = counted(counts, channel, part);
      publish();
    }
    return true;
  }

  publish();
  const channels: Channel[] = ['preview', 'live'];
  const present = channels.filter((channel) => !missing(counts.heads, channel));
  const checking = result(read.check(signal, present)).then((answer) => {
    check = answer;
    publish();
  });
  const [agree] = await Promise.all([readCounts(), checking]);
  return agree && matchesCheck(counts.heads, check?.answer) ? { ...first, counts, check } : null;
}

export async function readScreen(core: CoreClient, site: string, question: Question, signal: AbortSignal, show?: Show) {
  for (let i = 0; i < 3; i++) {
    const reading = await attempt(core, site, question, signal, i === 0 ? show : undefined);
    signal.throwIfAborted();
    if (reading) return reading;
  }
  throw new Error('The releases keep changing. Read again to refresh the results.');
}

function useOpening(core: CoreClient, site: string, opening: Question) {
  const [reading, setReading] = useState<Reading | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const control = new AbortController();
    const show = (next: Reading) => !control.signal.aborted && setReading(next);
    setError('');
    readScreen(core, site, opening, control.signal, reading ? undefined : show).then(show, (error) => {
      if (!control.signal.aborted) setError(failureOf(error).message);
    });
    return () => control.abort();
  }, [core, site, opening]);
  return { reading, error, refreshing: !error && reading?.question.version !== opening.version };
}

// A refresh keeps the last matching page until the new reading replaces it.
function useList(read: ReturnType<typeof readers>, filter: Question | null, reading: Reading | null) {
  const [page, setPage] = useState<Listed | null>(null);
  useEffect(() => {
    if (!filter) return;
    const control = new AbortController();
    result(read.list(filter, control.signal)).then((rows) => {
      if (!control.signal.aborted) setPage({ question: filter, rows });
    });
    return () => control.abort();
  }, [read, filter]);
  if (filter) return page?.question === filter ? page : null;
  return page && page.question.version === reading?.question.version ? page : reading;
}

export function useRedirects(core: CoreClient, site: string, input: Question, typed: string, again: () => void) {
  const read = useMemo(() => readers(core, site), [core, site]);
  // Only a refresh replaces the opening request. Later questions use its counts and check.
  const opening = useMemo(() => input, [input.version]);
  const { reading, error, refreshing } = useOpening(core, site, opening);
  const view = input.automatic && reading ? reading.question.view : input.view;
  const query = { view, find: input.find };
  const filter = useMemo(() => (input === opening ? null : { ...input, view }), [input, opening, view]);
  const list = useList(read, filter, reading);
  const current = typed === input.find ? rowsFor(list, query) : undefined;
  const changed = !compatible(reading, current?.answer);
  useEffect(() => {
    if (changed && !refreshing && !error) again();
  }, [changed, refreshing, error, again]);

  // After giving up, a page of yet another release is not waited for: the rows say why, like the check.
  const conflict = error ? { answer: null, failure: { code: 'RELEASE_CHANGED', message: error } } : undefined;
  const rows = usePaged<AnyRow, RedirectList>(
    changed ? conflict : current,
    refreshing,
    (_, cursor, signal) => read.list(query, signal, cursor),
    sameHeads,
    again,
  );
  const check = usePaged<RedirectProblem, CheckPage>(
    reading?.check ?? conflict,
    refreshing,
    (first, cursor, signal) => read.check(signal, first.channel ? [first.channel] : [], cursor),
    (first, next) => first.told?.release === next.told?.release,
    again,
  );
  return { query, counts: reading?.counts ?? EMPTY, check, rows, error };
}
