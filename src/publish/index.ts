// Publisher (releases contract §3.5, §4, §6, §8.2–8.4, §11).
//
// Every operation follows the same durable sequence:
//   requested → (uploads, create-only) → prepared → commit_pending (target, base token
//   and the exact CAS body written to SQLite) → CAS of refs/live.json → committed +
//   invalidation_pending (one SQLite transaction) → immediate purge → final purge → done.
// A lost CAS (412) rebases per §6.3; an unknown CAS outcome is resolved per §6.6.
//
// Preview channel (contract §3.4): the same state
// machine with `channel: 'preview'` intents and CAS on refs/preview.json (own
// generation, created create-only at generation 1). All preview bodies, media
// and records are written under `preview/`; code releases are the shared
// `code/` objects of the live site. No invalidation: committed → done at once.
// A preview operation reads refs/live.json (its starting entries) but never
// writes it; live operations never read or write `preview/`.
//
// Code releases (contract §6.2, §6.3, §6.10):
//   prepareCode  — capture a pinned clean Git revision (git.js), validate, upload
//                  code/<cd>/…, code-releases/<cd>.json and code-provenance/<cd>/<sha>.json
//                  create-only. Never reads or writes refs/** or branches/**.
//   promoteCode  — live `code_release` operation for an explicit prepared cd ID and
//                  its pinned SHA; preserves the live content release; code/code race
//                  rules on 412 (noop / rebase onto current content / conflict / barrier).
//   rollbackCode — live `rollback_code` to a code ID from committed live history;
//                  preserves content; never rebases.
//   init         — the first code release is captured the same way.
//
// Repository provenance (contract §6): init and
// prepareCode accept the verified repository binding `{ mode, identity }`
// (per call, or as the publisher's `repository` option: an object or an async
// function, resolved before any capture or upload) and record it as
// `source_repository` on the operation, the code-provenance record and the new
// site release. promoteCode/rollbackCode reuse the recorded value and never
// need the checkout. Code IDs and existing artifacts are unchanged.

import { OPEN_STATES, retainedBindingRoots } from './binding-retention.js';
import { commitSteps } from './commit.js';
import { type PublishIntent, type PublisherDatabase, openDatabase } from './db.js';
import { PublishError } from './errors.js';
import { invalidationSteps } from './invalidation.js';
import type { MigrationReview } from './pending-preview.js';
import { publisherSettings } from './publisher-settings.js';
import { type PublishResult, type Publisher, type PublisherOptions, isSiteReleaseId } from './publisher-types.js';
import {
  codeOperations,
  contentOperations,
  migrationOperations,
  previewOperations,
  publisherCore,
  sharedSteps,
} from './publisher-wiring.js';
import type { PublisherCore } from './publisher-core.js';
import type { Purger } from './purge-types.js';
import { reconciliation, recoverOp, statusOp } from './recover.js';
import { createRecordingPurger } from './recording-purger.js';
import { createRowRunner, purgerTarget } from './refresh-rows.js';
import { recordSizeGate } from './size-gate.js';
import { type StateLock, createStateLock } from '../shared/state-lock.js';
import { guardedLock } from '../sites/binding-guard.js';

// ---------------------------------------------------------------- public types (the barrel)

export type { ProgressStage, PublishProgress } from './progress-events.js';

export { PublishError } from './errors.js';

export type { MigrationReview } from './pending-preview.js';

export type { PublishErrorCode } from './errors.js';

export type {
  CommittedState,
  IntentBase,
  IntentInvalidation,
  IntentInvalidationState,
  IntentTarget,
  InvalidationPhase,
  InvalidationRow,
  InvalidationRowState,
  OperationKind,
  OperationRow,
  OperationState,
  PublishIntent,
  PublisherDatabase,
  PurgeLogEntry,
  RetainedEntry,
  SelectedPage,
  SnapshotEntry,
  ExpectedVersion,
  SourceInput,
} from './db.js';

export type {
  Channel,
  CodeProvenanceRecord,
  CodeReleaseId,
  CodeReleaseRecord,
  ContentEntry,
  ContentEntryMetadata,
  ContentReleaseId,
  ContentReleaseRecord,
  OperationId,
  SiteRefRecord,
  SiteReleaseId,
  SiteReleaseRecord,
  SourceRepository,
} from './records.js';

export { isSiteReleaseId } from './publisher-types.js';

export type {
  InvalidationRun,
  InvalidationSettlement,
  ObjectWarning,
  PreviewVersion,
  PublishResult,
  Publisher,
  PublisherHooks,
  PublisherOptions,
  PublisherStatus,
  RecoverResult,
  RepositoryOption,
  SnapshotObservation,
  StatusOptions,
} from './publisher-types.js';

export type {
  CaptureRequest,
  CommitMigrationRequest,
  PagesRequest,
  PrecommitCheck,
  PrecommitContext,
  PrepareMigrationRequest,
  PreviewRequest,
  PromoteRequest,
  RollbackRequest,
} from './publisher-requests.js';

export type { HookRelease, PendingForCache, Purger, PurgeRequest } from './purge-types.js';

type Operations = ReturnType<typeof migrationOperations>;

/** The interface the operations are reached through: the mutating ones under the state lease. */
function publisherInterface(ops: Operations & PublisherRuns, core: PublisherCore, leases: Leases): Publisher {
  const { lock, refreshLock } = leases;
  const { db, store } = core;
  const locked =
    <A extends unknown[], R>(command: string, fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> =>
      lock.run(command, () => fn(...args));
  return {
    init: locked('init', ops.init),
    prepareCode: locked('code prepare', ops.prepareCode),
    promoteCode: locked('code release', ops.promoteCode),
    rollbackCode: locked('code rollback', ops.rollbackCode),
    publish: locked('publish', ops.publish),
    preview: locked('preview', ops.preview),
    unpublish: locked('unpublish', ops.unpublish),
    unpreview: locked('unpreview', ops.unpreview),
    rollback: locked('rollback', ops.rollback),
    prepareMigration: locked('migrate prepare', ops.prepareMigration),
    commitMigration: locked('migrate commit', ops.commitMigration),
    reviewMigration: async (preview: string): Promise<MigrationReview> => {
      if (!isSiteReleaseId(preview)) {
        throw new PublishError('PUBLISH_BAD_REQUEST', '`preview` must be a preview site release (sr_<32 hex>).');
      }
      return ops.pending.reviewMigration(preview);
    },
    status: ops.status,
    previewVersion: ops.previewVersion,
    recover: locked('recover', ops.recover),
    refreshForSitemaps: locked('refresh for sitemaps', ops.refreshForSitemaps),
    runInvalidations: ops.runInvalidations,
    settleInvalidation: ops.settleInvalidation,
    // Not part of the interface: test/ops helpers.
    purgeLog: () => db.purgeLog(),
    history: (operationId: string) => db.history(operationId),
    invalidations: (operationId: string) => db.invalidationsFor(operationId),
    bindingRoots: () => retainedBindingRoots(store, db.intentsInStates(OPEN_STATES)),
    close: () => {
      lock.dispose();
      refreshLock.dispose();
      db.close();
    },
  };
}

interface Leases {
  lock: StateLock;
  refreshLock: StateLock;
}

/** The runs that are not operations: cache refreshes, recovery and status. */
type PublisherRuns = ReturnType<typeof invalidationSteps> &
  ReturnType<typeof recoverOp> &
  ReturnType<typeof statusOp> &
  Pick<ReturnType<typeof reconciliation>, 'refreshForSitemaps'>;

export async function createPublisher(options: PublisherOptions = {}): Promise<Publisher> {
  const settings = publisherSettings(options);
  const db = openDatabase(settings.dbPath, settings.linkIntent ?? undefined);
  try {
    return publisherOver(db, settings, options.writeGuard);
  } catch (error) {
    db.close();
    throw error;
  }
}

function publisherOver(
  db: PublisherDatabase,
  settings: ReturnType<typeof publisherSettings>,
  guard: PublisherOptions['writeGuard'],
): Publisher {
  const { site, now, lockWaitMs, purger, settleDelayMs } = settings;
  // One writer per state directory: every mutating call below holds the state lease.
  // Each mutating call checks the site's binding again inside the lease (a storage move's fence).
  const lock = guardedLock(createStateLock(db.raw, { waitMs: lockWaitMs, label: `publisher ${site}`, now }), guard);
  // settleInvalidation() waits for the lease at most a few seconds per pass (it retries until its own deadline).
  const refreshLock = createStateLock(db.raw, { waitMs: Math.min(lockWaitMs, 5000), label: `publisher ${site}`, now });
  const activePurger: Purger | null = purger === undefined ? createRecordingPurger() : purger;
  const activeTarget: string | null = activePurger ? purgerTarget(activePurger) : null;
  const core = publisherCore(db, settings);
  // The commit point is wired after the operations its lost CAS rebases; they call it later.
  const commitLoop = (intent: PublishIntent): Promise<PublishResult> => commitPoint.commitLoop(intent);
  const shared = sharedSteps(core, settings, commitLoop);
  const { nowMs, ts } = core;
  const rows = createRowRunner({ db, site, activePurger, settleDelayMs, nowMs, ts, loadLive: shared.loadLive });
  if (rows.hasSeveralCaches) db.allowRefreshRowsPerCache();
  const code = codeOperations(core, shared, settings);
  const ops = migrationOperations(core, previewOperations(core, contentOperations(core, code, settings)));
  const sizeGate = recordSizeGate(core, settings.maxRecordBytes);
  const commitPoint = commitSteps(core, { ...ops, ...rows, ...sizeGate, activeTarget });
  const refreshSteps = { ...rows, activePurger, settleDelayMs, lock, refreshLock };
  const invalidation = invalidationSteps(core, refreshSteps);
  const { reconcileWithStore, refreshForSitemaps, pendingByCache } = reconciliation(core, {
    ...ops,
    ...rows,
    activeTarget,
    commit: commitPoint.commit,
  });
  const recovery = { ...ops, ...invalidation, ...commitPoint, reconcileWithStore, pendingByCache };
  const runs = {
    ...invalidation,
    refreshForSitemaps,
    ...recoverOp(core, recovery),
    ...statusOp(core, { ...recovery, activePurger, activeTarget, liveOrigin: settings.liveOrigin }),
  };
  return publisherInterface({ ...ops, ...runs }, core, { lock, refreshLock });
}
