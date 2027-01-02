// Read-only discovery of one source for its pending edits (./pending.ts, `foliwake source pending`,
// GET /api/sites/:id/pending): create → beginScan → listItems until complete, exactly as a sync
// lists, with the sync's item cache (a warm listing; unchanged files are not downloaded again).
// Never reads a page or a media file, never begins an attempt, never takes the state lease, never
// selects or binds anything (a check job, ./check-job.ts). Items a path mapping ignores are
// dropped (a sync never reads them either). An editor name that carries a credential value of the
// source is dropped. Never throws for a source problem: `ok: false` with its code.
import { mkdir } from 'node:fs/promises';

import { type ListedTables, listTables, planTables } from '../collections/pending-tables.js';
import { type ListedDocuments, listWaitingDocuments } from '../collections/pending-documents.js';
import { tablePlanOf } from './acquire.js';

import { type CheckOptions, withCheckJob } from './check-job.js';
import { JobFailure } from './job-errors.js';
import { DEFAULT_LIMITS } from './coordinator.js';
import { screenListed } from './listed-paths.js';
import { compileRules } from './mappings.js';
import type { ItemBatch, ItemDescriptor, ScanHandle } from './plugin-api.js';
import { accessPrincipal } from './scoped.js';
import type { SourceSite } from './snapshots.js';
import { validateItemBatch, validateScanHandle } from './validate.js';

/**
 * What `listSourceItems` answers: the complete discovery (mapping-ignored items dropped), the documents collections
 * read from the source and, of a source pinned to a revision, their tables (null: not compared); or why there is none.
 */
interface Listed extends Pick<ScanHandle, 'binding' | 'consistency'> {
  ok: true;
  items: ItemDescriptor[];
  tables: ListedTables | null;
  documents?: ListedDocuments;
}
export type ListedSource =
  | Listed
  | { ok: false; code: string; message: string; retryAfterMs: number | null };

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export async function listSourceItems(site: SourceSite, sourceId: string, options: Omit<CheckOptions, 'scope'>): Promise<ListedSource> {
  const failed = (code: string, message: string, retryAfterMs: number | null = null): ListedSource => ({ ok: false, code, message, retryAfterMs });
  await mkdir(options.scratchDir, { recursive: true, mode: 0o700 });
  return withCheckJob(site, sourceId, options, { stateDir: site.stateDir, defaultTimeoutMs: 60_000 }, failed, async (check) => {
    const { source, redact, leaks } = check;
    try {
      const access = await accessPrincipal(site.stateDir, source.plugin, check.credentials);
      const planned = await planTables(check.job, tablePlanOf);
      const active = await check.open({ configDigest: source.readConfigDigest ?? source.configDigest, access });
      const scan = await check.call('scan', (op) => active.call('beginScan', [{ kind: 'all' }, op]), validateScanHandle);
      if (leaks(scan.binding) || leaks(scan.revision) || leaks(scan.scanId)) throw new JobFailure('SOURCE_INVALID_OUTPUT', 'the scan handle contains a credential value');
      const items: ItemDescriptor[] = [];
      const seen = new Set<string>();
      const cursors = new Set<string>();
      const maxItems = options.limits?.maxItems ?? DEFAULT_LIMITS.maxItems;
      let cursor: string | null = null;
      for (;;) {
        const from: string | null = cursor;
        const batch: ItemBatch = await check.call('list', (op): Promise<unknown> => active.call('listItems', [scan.scanId, from, op]), validateItemBatch);
        for (const item of batch.items) {
          if (seen.has(item.nativeId)) throw new JobFailure('SOURCE_INVALID_OUTPUT', `discovery listed item ${JSON.stringify(redact(item.nativeId))} twice`);
          const fingerprints = [item.fingerprint, item.editFingerprint];
          if ([item.nativeId, item.revision, item.title, ...fingerprints].some(leaks)) throw new JobFailure('SOURCE_INVALID_OUTPUT', 'a listed item contains a credential value');
          seen.add(item.nativeId);
          const { modifiedBy, ...rest } = item;
          items.push(modifiedBy && !leaks(modifiedBy.name) ? { ...rest, modifiedBy } : rest);
        }
        if (items.length > maxItems) throw new JobFailure('SOURCE_LIMIT_EXCEEDED', `more than ${maxItems} items: the discovery is incomplete`);
        if (batch.complete) break;
        if (batch.next === null || cursors.has(batch.next)) throw new JobFailure('SOURCE_INVALID_OUTPUT', 'discovery repeated a cursor without completing');
        cursors.add(batch.next);
        cursor = batch.next;
      }
      items.sort((a, b) => compare(a.nativeId, b.nativeId));
      const listed = screenListed(items, source.id, compileRules(source.mappings), leaks);
      const { binding, consistency, scanId } = scan;
      const pinned = consistency === 'immutable-revision';
      const tables = pinned ? await listTables(check.job, active, scanId, planned) : null;
      const documents = await listWaitingDocuments(check.job, active, scanId);
      return { ok: true, binding, consistency, items: listed.items, tables, documents };
    } catch (error) {
      const failure = check.failure(error);
      return failed(failure.code, redact(failure.message), failure.retryAfterMs ?? check.retryAfterMs());
    }
  });
}
