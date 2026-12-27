// The selection step of a source sync, under the state lease (moved from coordinator.ts `syncSource`).
// One lease, one order: the core boundary and the scoped baseline (compare-and-set), identities
// re-checked against the current state, upstream binding and path conflicts, then the new bindings
// committed, `read_by` recorded BEFORE selected.json is replaced, the selection, and the attempt row.
// It works on the lease's `db` and never opens the state database itself; credentials never reach it.
import { lstat, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { type Digest, canonicalJson } from '../shared/canonical.js';
import { count, phase } from '../observability/timings.js';
import { type SourceConfig, SourceError } from './config.js';
import {
  type IdentityState,
  bindAsIs,
  bindKey,
  bindPageIds,
  commitBindings,
  newBindingRows,
  readIdentityState,
  verifyIdentity,
} from './identity.js';
import type { SourceDiagnostic } from './plugin-api.js';
import { ACQUISITION_RECORD, acquisitionRecordText, readAcquisitionRecord } from './scoped.js';
import {
  type Selection,
  type SnapshotId,
  type SourceSite,
  readManifest,
  readSelection,
  replaceFile,
  selectionBlocked,
  snapshotDir,
} from './snapshots.js';
import { type AttemptStatus, failedItemsOf, finishAttempt } from './attempts.js';
import { selectWithEvidence } from './selection-evidence.js';
import type { ScopePlan } from './scope-plan.js';
import { commitReplacements, withReplacements } from './page-replace.js';
import { rejectionOf } from './job-errors.js';
import { diag } from './sync-job.js';
import type { Complete } from './acquire.js';
import { internTree } from './objects.js';
import { collectSnapshots } from './snapshot-gc.js';
import type { SyncOptions } from './coordinator.js';

/** What the selection step knows, all of it read before the lease. */
export interface SelectFacts {
  site: SourceSite;
  source: SourceConfig;
  sequence: number;
  now: () => Date;
  configDigest: Digest;
  /** The source's configuration digest read again right before the lease. */
  current: Digest | null;
  /** Bindings outside the single-folder layout (needsLedger). */
  ledger: boolean;
  /** The published pages read from the store right before the lease (null without the ledger). */
  freshAtSelect: Parameters<typeof verifyIdentity>[2];
  /** A merge that retains baseline items selects only onto that same baseline. */
  casBaseline: Selection | null;
  /** The scope plan made at accept (an incremental sync overtaken by a newer one is superseded). */
  plan: ScopePlan | null;
  acquired: Complete;
  options: Pick<SyncOptions, 'beforeSelection' | 'hooks'>;
}

/** How the selection ended (the attempt row is finished with it). */
export interface Selected {
  status: Exclude<AttemptStatus, 'running'>;
  code: string | null;
  message: string;
  /** What the result of the sync tells in place of the acquisition's own: the problems the selection found, too. */
  told?: { diagnostics: SourceDiagnostic[] };
}

type Finish = (
  status: Exclude<AttemptStatus, 'running'>,
  code: string | null,
  diagnostics?: readonly SourceDiagnostic[],
  chosen?: SnapshotId | null,
) => void;

// finishAttempt() stores at most 1000 and marks the attempt truncated beyond that.
export const stored = (diagnostics: readonly SourceDiagnostic[]): SourceDiagnostic[] => [...diagnostics];

/** The whole selection under the lease, in its fixed order; `db` is the lease's. */
export async function selectAcquired(db: DatabaseSync, facts: SelectFacts): Promise<Selected> {
  const { source, sequence, acquired, options } = facts;
  const { snapshot } = acquired;
  const finish = finisher(db, facts);
  const early = await boundaryRefusal(db, facts, finish);
  if (early) return early;
  const outdated = await itemsRefusal(facts, finish);
  if (outdated) return outdated;
  const identities = await checkIdentities(db, facts, finish);
  if ('refused' in identities) return identities.refused;
  const unbound = await bindNew(db, facts, finish, identities.verifiedAtSelect);
  if (unbound) return unbound;
  await options.hooks?.afterBindings?.({ source: source.id, sequence, snapshot });
  await recordReads(facts);
  const { site, configDigest, current, now } = facts;
  const outcome = await selectWithEvidence(db, site, source.id, {
    snapshot,
    configDigest,
    sequence,
    currentConfigDigest: current,
    readsRecorded: true,
    now,
  });
  const status = outcome.selected && outcome.unchanged ? ('unchanged' as const) : ('selected' as const);
  finish(status, null, acquired.diagnostics, snapshot);
  if (status === 'selected') await collectAfterSelect(db, facts);
  return {
    status,
    code: null,
    message:
      status === 'unchanged' ? `snapshot ${snapshot} stays selected (no changes)` : `selected snapshot ${snapshot}`,
  };
}

// F5: the source's snapshots no root holds any more go, with the objects only they linked (snapshot-gc.ts).
// Never fails the selection: it is already made; a problem is logged and the next run tries again.
async function collectAfterSelect(db: DatabaseSync, facts: SelectFacts): Promise<void> {
  try {
    const report = await phase('snapshot.gc', () => collectSnapshots(facts.site, db, { dryRun: false, now: facts.now().getTime(), only: facts.source.id }));
    count('snapshot.gc.removed', report.removed.length);
  } catch (error) {
    console.error(`[sync ${facts.source.id}] removing old snapshots failed (the selection stands): ${(error as Error).message}`);
  }
}

// The attempt row, finished with this job's outcome.
function finisher(db: DatabaseSync, facts: SelectFacts): Finish {
  const { site, source, sequence, now, acquired } = facts;
  const finish = (
    status: Exclude<AttemptStatus, 'running'>,
    code: string | null,
    diagnostics: readonly SourceDiagnostic[] = acquired.diagnostics,
    chosen: SnapshotId | null = null,
  ): void => {
    finishAttempt(db, {
      site: site.id,
      source: source.id,
      sequence,
      now,
      status,
      code,
      snapshot: chosen,
      revision: acquired.scan.revision,
      binding: acquired.scan.binding,
      items: acquired.items.length,
      errors: diagnostics.filter((d) => d.severity === 'error').length,
      warnings: diagnostics.filter((d) => d.severity === 'warning').length,
      failedItems:
        status === 'rejected'
          ? failedItemsOf(
              diagnostics,
              new Map([...acquired.outcome.assigned].map(([k, v]) => [k, v.pageId])),
              source.id,
            )
          : [],
      diagnostics: stored(diagnostics),
    });
  };
  return finish;
}

// Core's boundary (cancelled, claim lost), then the scoped baseline's compare-and-set.
async function boundaryRefusal(db: DatabaseSync, facts: SelectFacts, finish: Finish): Promise<Selected | null> {
  const { site, source, sequence, casBaseline, options } = facts;
  const boundary = options.beforeSelection?.(db) ?? 'ok';
  if (boundary === 'cancelled') {
    finish('cancelled', 'SOURCE_CANCELLED');
    return {
      status: 'cancelled' as const,
      code: 'SOURCE_CANCELLED',
      message: 'the sync was cancelled before its selection; nothing was selected',
    };
  }
  if (boundary === 'claim-lost') {
    finish('not-selected', 'CORE_CLAIM_LOST');
    return {
      status: 'not-selected' as const,
      code: 'CORE_CLAIM_LOST',
      message: 'recovery took this operation over while it ran; nothing was selected',
    };
  }
  if (casBaseline) {
    const current = await readSelection(site, source.id);
    if (!current || current.snapshot !== casBaseline.snapshot || current.sequence !== casBaseline.sequence) {
      // An incremental sync overtaken by a newer one is superseded, as a full sync would be.
      if (facts.plan?.incremental && current && current.sequence > sequence) {
        finish('not-selected', 'SOURCE_SUPERSEDED');
        return {
          status: 'not-selected' as const,
          code: 'SOURCE_SUPERSEDED',
          message: `a newer sync (sequence ${current.sequence}) already selected a snapshot`,
        };
      }
      finish('not-selected', 'SCOPED_BASELINE_CHANGED');
      return {
        status: 'not-selected' as const,
        code: 'SCOPED_BASELINE_CHANGED',
        message: `the selection changed while this scoped update ran (baseline ${casBaseline.snapshot} sequence ${casBaseline.sequence}, now ${current ? `${current.snapshot} sequence ${current.sequence}` : 'none'}); nothing was merged — retry from the current selection`,
      };
    }
  }
  return null;
}

// The pages were rendered without the lease: a picture they show may be in the trash since.
async function itemsRefusal({ acquired }: SelectFacts, finish: Finish): Promise<Selected | null> {
  const problems = await acquired.itemsAtSelect();
  const rejection = rejectionOf(problems);
  if (rejection === null) return null;
  const { code, message } = rejection;
  const diagnostics = [...acquired.diagnostics, ...problems];
  finish('rejected', code, diagnostics);
  return { status: 'rejected', code, message, told: { diagnostics } };
}

// The identities, binding and paths this job used must still be the ones the current state gives.
async function checkIdentities(
  db: DatabaseSync,
  facts: SelectFacts,
  finish: Finish,
): Promise<{ refused: Selected } | { verifiedAtSelect: boolean }> {
  const { site, source, now, ledger, freshAtSelect, acquired } = facts;
  let latest: IdentityState;
  let verifiedAtSelect = false;
  try {
    ({ state: latest, verified: verifiedAtSelect } = ledger
      ? verifyIdentity(db, site.id, freshAtSelect, now)
      : { state: readIdentityState(db, site.id), verified: true });
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    finish('failed', error.code);
    return { refused: { status: 'failed' as const, code: error.code, message: error.message } };
  }
  // The identities this job used must still be the ones the current state gives (never reassign).
  const again = ledger
    ? withReplacements(bindPageIds({ sources: site.sources, requests: acquired.requests, state: latest }), {
        source: source.id,
        requests: acquired.requests,
        items: acquired.replace.items,
        predicted: acquired.replace.predicted,
        state: latest,
      }).outcome
    : bindAsIs(acquired.requests);
  const changed =
    acquired.requests.some(
      (r) =>
        again.assigned.get(bindKey(r.source, r.nativeId))?.pageId !==
        acquired.outcome.assigned.get(bindKey(r.source, r.nativeId))?.pageId,
    ) || again.conflicts.length > 0;
  if (changed) {
    finish('failed', 'SOURCE_SYNC_FAILED');
    return {
      refused: {
        status: 'failed' as const,
        code: 'SOURCE_SYNC_FAILED',
        message: 'page identities changed while this sync was running (another job bound some of them); sync again',
      },
    };
  }
  const known = latest.sourceIds.find((r) => r.source === source.id);
  if (known && known.binding !== null && known.binding !== acquired.scan.binding) {
    const d = diag(
      source,
      'sync',
      'SOURCE_BINDING_CHANGED',
      `the upstream binding changed to ${acquired.scan.binding ?? 'none'} (accepted: ${known.binding})`,
    );
    finish('rejected', d.code, [...acquired.diagnostics, d]);
    return { refused: { status: 'rejected' as const, code: d.code, message: d.message } };
  }
  for (const other of site.sources) {
    if (other.id === source.id) continue;
    const selection = await readSelection(site, other.id);
    if (!selection) continue;
    const taken = new Set((await readManifest(site, other.id, selection.snapshot)).items.map((i) => i.path));
    const clash = acquired.items.find((i) => taken.has(i.path));
    if (clash) {
      const d = diag(
        source,
        'sync',
        'SOURCE_PATH_CONFLICT',
        `path ${clash.path} was selected by source "${other.id}" meanwhile`,
        { nativeId: clash.native_id },
      );
      finish('rejected', d.code, [...acquired.diagnostics, d]);
      return { refused: { status: 'rejected' as const, code: d.code, message: d.message } };
    }
  }
  return { verifiedAtSelect };
}

// A newer selection or a changed configuration blocks; then the new bindings are committed.
async function bindNew(
  db: DatabaseSync,
  facts: SelectFacts,
  finish: Finish,
  verifiedAtSelect: boolean,
): Promise<Selected | null> {
  const { site, source, sequence, now, configDigest, current, ledger, casBaseline, acquired } = facts;
  const blocked = await selectionBlocked(site, source.id, { configDigest, sequence, currentConfigDigest: current });
  if (blocked) {
    const code =
      blocked.reason === 'config-changed'
        ? 'SOURCE_CONFIG_CHANGED'
        : casBaseline
          ? 'SCOPED_BASELINE_CHANGED'
          : 'SOURCE_SUPERSEDED';
    finish('not-selected', code);
    return {
      status: 'not-selected' as const,
      code,
      message:
        blocked.reason === 'config-changed'
          ? 'the source configuration changed during the sync'
          : `a newer sync (sequence ${blocked.current?.sequence}) already selected a snapshot`,
    };
  }
  const newRows = ledger ? newBindingRows(site.id, acquired.outcome, now) : [];
  // New bindings need a verification made at selection time (fresh), not only the accept-time one.
  if (newRows.length && !verifiedAtSelect) {
    const message = `${newRows.length} new page id(s) cannot be reserved: the published releases could not be read completely from the store (or only an older copy); nothing is bound from a remembered list. Make the store reachable and sync again`;
    finish('failed', 'SOURCE_IDENTITY_UNVERIFIED');
    return { status: 'failed' as const, code: 'SOURCE_IDENTITY_UNVERIFIED', message };
  }
  // Published-path clashes are checked per publication (preview/publish of the selected pages), not for a whole
  // snapshot.
  try {
    // Bindings only outside the single-folder layout; there the snapshot only validates the folder.
    if (ledger)
      commitBindings(
        db,
        site.id,
        commitReplacements(db, site.id, newRows, acquired.replace.replacements, { now, by: 'sync', reason: 'sync' }),
        [{ source: source.id, plugin: source.plugin, binding: acquired.scan.binding }],
        now,
        new Map(acquired.items.map((i) => [i.page_id, i.path])),
      );
  } catch {
    finish('failed', 'SOURCE_SYNC_FAILED');
    return {
      status: 'failed' as const,
      code: 'SOURCE_SYNC_FAILED',
      message: 'a page ID was bound by another job meanwhile; sync again (nothing is reassigned)',
    };
  }
  return null;
}

// The snapshot moved into snapshots/ (or reused) with the record of this attempt's reads.
async function recordReads(facts: SelectFacts): Promise<void> {
  const { site, source, sequence, now, acquired } = facts;
  const { snapshot } = acquired;
  const target = snapshotDir(site, source.id, snapshot);
  const exists = await lstat(target).then(
    () => true,
    () => false,
  );
  count(exists ? 'snapshot.reused' : 'snapshot.created');
  // Which items this selection READ (F1+F2): `read_by[native] = sequence` for this attempt's reads, written BEFORE
  // selected.json (still under the lease). Kept items keep an older sequence (or none): not verified for a new
  // publication. A failure here fails the attempt; nothing is selected.
  const ours = Object.fromEntries(acquired.readIds.map((id) => [id, sequence]));
  const confirmedOurs = Object.fromEntries(acquired.confirmedIds.map((id) => [id, sequence]));
  if (exists) {
    await rm(acquired.tmp, { recursive: true, force: true });
    // The same snapshot again: its record (written by the attempt that created it) gains this attempt's reads.
    const { record: existing } = await readAcquisitionRecord(target, acquired.identity, snapshot);
    const base = existing ?? acquired.record;
    await replaceFile(
      path.join(target, ACQUISITION_RECORD),
      acquisitionRecordText({
        ...base,
        read_by: { ...(existing?.read_by ?? {}), ...ours },
        confirmed_by: { ...(existing?.confirmed_by ?? {}), ...confirmedOurs },
        ...(acquired.record.fingerprints ? { fingerprints: acquired.record.fingerprints } : {}),
        ...(acquired.record.edits ? { edits: acquired.record.edits } : {}),
      }),
    );
  } else {
    await writeFile(
      path.join(acquired.tmp, 'manifest.json'),
      canonicalJson({ ...acquired.identity, created_at: now().toISOString() }),
      { flag: 'wx' },
    );
    await writeFile(
      path.join(acquired.tmp, ACQUISITION_RECORD),
      acquisitionRecordText({ ...acquired.record, read_by: ours, confirmed_by: confirmedOurs }),
      { flag: 'wx' },
    );
    // F2: the new snapshot's files become links of the site's objects (objects.ts) before it is visible.
    await phase('snapshot.intern', () => internTree(site.stateDir, path.join(acquired.tmp, 'files'), acquired.identity.files));
    await rename(acquired.tmp, target);
  }
}
