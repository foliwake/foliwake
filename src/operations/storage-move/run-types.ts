// What a run of a storage move (./run.ts, ./switch.ts) is given by its caller (core's handler): the two
// places, the site's state folder and locks, and the few things only core can do (the site entry, its
// operation row, the caches).
import type { DatabaseSync } from 'node:sqlite';

import type { CredentialedSite } from '../../sites/config.js';
import type { CatalogMove } from './catalog-move.js';
import type { PassOptions } from './copy.js';
import type { MoveRun } from './move-runs.js';
import type { MoveStore } from './move-store.js';
import type { MoveStep, Place } from './records.js';

export interface CacheResult {
  target: 'varnish' | 'cloudflare' | 'app';
  ok: boolean;
}

export interface RunPorts {
  /** The operation that works on the move. */
  operation: string;
  site: { org: string; id: string; stateDir: string; dbPath: string; lockWaitMs?: number | undefined };
  /** The site's deploy lock (a file): held with the state lease while the switch writes. */
  deployLock: string;
  from: Place;
  to: Place;
  /** The store settings of both places, keys resolved. */
  fromConfig: CredentialedSite['store'];
  toConfig: CredentialedSite['store'];
  /** True once a stop was asked for (the work stops at its next safe point). */
  shouldStop(): boolean;
  /** The step the run is at, and a stage in words (`copy: 12 of 40 files`). */
  progress(step: MoveStep, stage: string): void;
  /**
   * Under the site's locks, on the state database, before the switch writes: `ok` makes the operation one
   * that cannot be stopped any more; a stop asked for before wins (`cancelled`); `claim-lost` when
   * recovery took the operation.
   */
  commitBoundary(db: DatabaseSync): 'ok' | 'cancelled' | 'claim-lost';
  /** Points the site's entry at the new storage (revision-guarded). */
  commitEntry(): Promise<void>;
  /** Whether the site's settings, read again, name the new storage. */
  settingsFollow(): Promise<boolean>;
  /** Drops the site's HTML from each configured cache. */
  refreshCaches(): Promise<CacheResult[]>;
  /** A line for the server's log (bucket names and paths allowed, never a key value). */
  log(line: string): void;
  /** How long the switch waits for other work of the site to end before it gives up (default 60 s). */
  switchWaitMs?: number;
}

/** What a run starts from: the move's tables, its row as the run started, and the ports. */
export interface MoveInput {
  store: MoveStore;
  run: MoveRun;
  ports: RunPorts;
  from: Place;
  to: Place;
  pass: PassOptions;
}

/** One run, with its steps for the site's media catalog. */
export interface MoveContext extends MoveInput {
  catalog: CatalogMove;
}

export interface MoveTotals {
  objects: number;
  bytes: number;
  /** Objects this move wrote to the new storage. */
  copied: number;
  /** Objects the new storage held already (a resumed copy, the move's own earlier writes counted once). */
  alreadyThere: number;
}

export type RunOutcome = { stopped: true } | { stopped: false; totals: MoveTotals; caches: CacheResult[] };

/** Where a run is (the points a test may stop a run at, to see that a resume goes on from there). */
export type MovePhase =
  | 'bound'
  | 'copied'
  | 'verified'
  | 'converged'
  | 'final'
  | 'rebound'
  | 'fenced'
  | 'opened'
  | 'activated'
  | 'entry-committed'
  | 'committed'
  | 'swept';

/**
 * A test seam, never set by the engine: `atPhase` runs as a run reaches a phase (a test kills its process
 * there); `places` may wrap the two places (a test counts the requests).
 */
export const moveTestHooks: {
  atPhase?: (phase: MovePhase) => void | Promise<void>;
  places?: (from: Place, to: Place) => [Place, Place];
} = {};

export async function phaseReached(phase: MovePhase): Promise<void> {
  await moveTestHooks.atPhase?.(phase);
}
