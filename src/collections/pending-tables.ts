// The tables of collections in the check of waiting edits (sources/pending.ts): what the pinned revision of a source
// holds now, compared exactly with what the selected snapshot keeps. Nothing is stored. Only sources pinned to a
// revision are read here: their files are in the engine's own copy, so reading one again costs no upstream request.
import { readTable, TABLE_LIMITS, tableDigest, TabularError } from '@foliwake/tabular-core';

import type { Digest } from '../shared/canonical.js';
import type { CheckedSession } from '../sources/checked-session.js';
import { JobFailure } from '../sources/job-errors.js';
import type { JobContext } from '../sources/sync-job.js';
import { type TableRequest, unionColumns } from './requests.js';
import { fileOf, type TablePlan } from './sync-tables.js';

/** What a sync would keep of a table now: its digest, or why there is none. */
export type TableNow = Digest | 'missing' | 'invalid' | 'unread';

/** Table path → what it holds now; `complete`: every collection of the site's code could be read. */
export interface ListedTables {
  now: ReadonlyMap<string, TableNow>;
  complete: boolean;
}

export type TableChangeKind = 'changed' | 'new' | 'removed' | 'unknown';

/** The digest of the raw table a sync keeps: every code's columns, else the live columns alone (table-passes.ts). */
function digestOf(job: JobContext, request: TableRequest, bytes: Uint8Array): TableNow {
  const limits = job.options.tableLimits ?? TABLE_LIMITS;
  const { signal } = job.controller;
  for (const columns of [unionColumns(request), request.live]) {
    if (columns === null) continue;
    try {
      return tableDigest(readTable(bytes, request.format, columns, limits, { signal }));
    } catch (error) {
      if (!(error instanceof TabularError)) throw error;
    }
  }
  return 'invalid';
}

async function tableNow(job: JobContext, session: CheckedSession, scanId: string, request: TableRequest) {
  const { maxBytes } = job.options.tableLimits ?? TABLE_LIMITS;
  try {
    const file = await fileOf(job, session, scanId, request, maxBytes);
    if (file.kind === 'ready') return digestOf(job, request, file.bytes);
    if (file.kind === 'missing') return 'missing';
    return file.retryable ? 'unread' : 'invalid';
  } catch (error) {
    if (!(error instanceof JobFailure) || job.controller.signal.aborted) throw error;
    return 'unread';
  }
}

/**
 * Plans the tables of a check (`job.tables`, told to the plugin); false when the site's code cannot be read. The check
 * goes on without them then: the tables the snapshot keeps are unknown, the pages are still compared.
 */
export async function planTables(job: JobContext, planOf: (job: JobContext) => Promise<TablePlan | null>) {
  try {
    job.tables = await planOf(job);
  } catch (error) {
    if (job.controller.signal.aborted) throw error;
    return false;
  }
  return job.options.collections !== undefined && (job.tables?.codeProblems.length ?? 0) === 0;
}

/** The table files the site's code reads from this source (`job.tables`), as the scan has them. */
export async function listTables(
  job: JobContext,
  session: CheckedSession,
  scanId: string,
  complete: boolean,
): Promise<ListedTables> {
  const now = new Map<string, TableNow>();
  const readable = session.has('readTableFile');
  for (const request of job.tables?.requests ?? []) {
    if (request.format === 'sheet') continue;
    now.set(request.path, readable ? await tableNow(job, session, scanId, request) : 'unread');
  }
  return { now, complete };
}

function kindOf(now: TableNow, kept: Digest | undefined): TableChangeKind | null {
  if (now === 'unread') return 'unknown';
  if (now === 'missing') return kept === undefined ? null : 'removed';
  if (now === 'invalid') return kept === undefined ? 'unknown' : 'changed';
  if (kept === undefined) return 'new';
  return now === kept ? null : 'changed';
}

/** The tables that differ from the ones the selected snapshot keeps (`kept`: its manifest's `tables`). */
export function tableChanges(
  { now, complete }: ListedTables,
  kept: Readonly<Record<string, Digest>>,
): Array<{ path: string; kind: TableChangeKind }> {
  const changes = [...now].map(([path, state]) => ({ path, kind: kindOf(state, kept[path]) }));
  // A kept table no code was found to read: nothing waits, unless that code could not be read.
  const lost = complete ? [] : Object.keys(kept).filter((path) => !now.has(path));
  for (const path of lost) changes.push({ path, kind: 'unknown' });
  return changes.flatMap(({ path, kind }) => (kind === null ? [] : [{ path, kind }]));
}
