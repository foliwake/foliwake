// Integration worker: runs durable commands one at a
// time per connection under a lease.
//
// update-preview: freshness P1 → full sync of the configured source → P2
// (retry once on a mismatch, then SOURCE_CHANGED_DURING_UPDATE) → preview of
// the selected snapshot (every page of that source, so pages that differ
// from live besides the requested ones become visible as `related`) → an
// immutable review target pinned to the preview release.
//
// publish-reviewed: the pins come from the stored review record and target
// only (expect.preview, expect.sources, the target's code). Expiry,
// connection and freshness are checked at execution start and again in the
// publisher's precommit check; then the bounded cache refresh wait.
//
// Crash correlation: the command → publisher intent association is written
// on the intent's first progress event and, failing the commit if it cannot
// be written, in the precommit check (so always before the CAS). A command
// resumed with an association is reconciled through the publisher's own
// recovery; while an outcome is unknown it never starts a new operation.
import { randomBytes } from 'node:crypto';

import { integrationLog } from '../observability/integration.js';
import type { ConnectionConfig } from './config.js';
import type { SiteEngine } from './engine.js';
import type { FreshnessReader } from './freshness.js';
import type { IntegrationStore } from './store.js';
import { type LoopState, workerLoop } from './worker-loop.js';
import { publishSteps } from './worker-publish.js';
import { confirmSteps, reviewSteps } from './worker-review.js';
import { commandSteps, operationSteps } from './worker-steps.js';
import { updateSteps } from './worker-update.js';

export { CommandFailure } from './worker-steps.js';

/** One connection as the worker and the server see it. */
export interface ConnectionRuntime {
  config: ConnectionConfig;
  engine: SiteEngine;
  store: IntegrationStore;
  freshness: FreshnessReader;
  /** Checked at accept, at claim and in the precommit check (false: suspended). */
  isActive(): boolean;
}

export interface WorkerOptions {
  leaseMs?: number;
  pollMs?: number;
  /** Bound of one cache refresh wait (default: the publisher's settle delay + 30 s, via the engine). */
  refreshTimeoutMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
  /**
   * Opt-in phase timings per command (src/observability/integration.ts): one report in this directory
   * (undefined: FOLIWAKE_INTEGRATION_TIMINGS_DIR, read per command; null: off).
   */
  timingsDir?: string | null;
}

export interface Worker {
  readonly owner: string;
  start(): void;
  /** Wakes the connection's loop (after a new command). */
  kick(connectionId: string): void;
  /** Runs until no command of any connection is runnable now (tests). */
  drain(): Promise<void>;
  /** Stops polling; in-flight work continues and keeps its lease until it finishes. */
  stop(): void;
  /** Resolves when no command is in flight. */
  idle(): Promise<void>;
  /** Stops everything at once without releasing leases: what a killed process leaves behind (tests, shutdown). */
  halt(): void;
}

export function createWorker(runtimes: ReadonlyMap<string, ConnectionRuntime>, { leaseMs = 60_000, pollMs = 1000, refreshTimeoutMs, now = () => new Date(), log = (line) => integrationLog.warn`${line}`, timingsDir }: WorkerOptions = {}): Worker {
  const owner = `worker-${process.pid}-${randomBytes(4).toString('hex')}`;
  const state: LoopState = { stopped: true, halted: false, running: new Map(), timers: new Set(), heartbeats: new Set() };

  const at = () => now();
  const ms = () => now().getTime();

  const { set, fail, deferReconcile } = commandSteps({ at, ms, isHalted: () => state.halted, log });
  const { checkDeadline, associating, settledOperation } = operationSteps({ at, ms, set, deferReconcile });
  const { runUpdate } = updateSteps({ at, ms, set, deferReconcile, checkDeadline, associating, settledOperation });
  const { reviewOf, alreadyPublished, gate } = reviewSteps({ ms, set });
  const { runConfirm } = confirmSteps({ at, set });
  const { runPublish } = publishSteps({ at, ms, set, deferReconcile, checkDeadline, associating, settledOperation, reviewOf, alreadyPublished, gate, refreshTimeoutMs });

  const steps = { runUpdate, runConfirm, runPublish, fail };
  return workerLoop({ runtimes, owner, leaseMs, pollMs, at, ms, log, timingsDir, state, steps });
}
