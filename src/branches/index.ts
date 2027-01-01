// Branch code selections (releases contract
// §3.4.1, §6.6). A branch is a named, CAS-guarded selection of a prepared,
// immutable code release. It never touches refs/live.json, refs/preview.json
// or another branch.
//
// Per operation: requested (intent with the exact selection record and ref
// body, in SQLite) → selection record uploaded create-only → commit_pending →
// CAS of branches/<label>/ref.json (create-only for the first selection) →
// done. A lost CAS never rebases: if another operation selected the same
// target it is a `noop`, otherwise `BRANCH_CONFLICT`. An unknown CAS outcome is
// resolved from committed history before an identical resend (contract §6.6).
import type { DatabaseSync } from 'node:sqlite';

import { type CodeReleaseId, type OperationId } from '../publish/records.js';
import { type Env, setting } from '@foliwake/release-formats/brand';
import { type StateLockOptions, createStateLock } from '../shared/state-lock.js';
import { mapBounded } from '../shared/bounded.js';
import { guardedLock } from '../sites/binding-guard.js';
import type { Store } from '../store/types.js';
import { type BranchHistoryRow, type BranchIntent, type BranchOperationState, openBranchDatabase } from './db.js';
import { createRemove } from './deletion.js';
import { type BranchDeleteResult, type BranchHooks, type RemoveRequest, type SelectRequest } from './requests.js';
import {
  type BranchLabel,
  type BranchOperationKind,
  type BranchRetirement,
  type SequenceLogEntry,
  type BranchSelectionRecord,
  type SelectionId,
  DEFAULT_BRANCH,
  branchLabel,
  branchNameProblem,
  committedHistory,
  readBranchRef,
  readSelection,
} from '@foliwake/release-formats/branches';
import { branchCasSteps } from './branch-cas.js';
import { branchHostSteps } from './branch-hosts.js';
import { current, intentStep, newOperationId } from './branch-intent.js';
import { branchSelectSteps } from './branch-select.js';

export type {
  BranchBase,
  BranchIntent,
  BranchOperationState,
  BranchTarget,
  BranchHistoryRow,
  BranchDatabase,
} from './db.js';
export type {
  BranchHostRecord,
  BranchLabel,
  BranchOperationKind,
  BranchRefRecord,
  BranchRetirement,
  BranchSelectionRecord,
  FoundBranchRef,
  HistoryItem,
  SelectionId,
} from '@foliwake/release-formats/branches';

export {
  DEFAULT_BRANCH,
  RESERVED_HOST_NAMES,
  branchHostKey,
  branchLabel,
  branchNameProblem,
  branchRefKey,
  branchSlug,
  committedCodeIds,
  committedHistory,
  isReadableHostName,
  isSiteReadableName,
  isValidBranchName,
  isValidLabel,
  parseSiteBranchHostLabel,
  readBranchRef,
  readSelection,
  readableHostName,
  selectionKey,
  siteBranchHostLabel,
  siteBranchHostSiteProblem,
  siteFallbackName,
} from '@foliwake/release-formats/branches';

/** Error codes of branch operations (results carry them; BranchError throws the name/collision ones). */
export type BranchErrorCode =
  | 'BRANCH_NAME_INVALID'
  | 'BRANCH_REQUEST_INVALID'
  | 'BRANCH_CODE_INVALID'
  | 'BRANCH_CODE_NOT_PREPARED'
  | 'BRANCH_SETTINGS_UNSUPPORTED'
  | 'BRANCH_LABEL_COLLISION'
  | 'BRANCH_STORE_FAILED'
  | 'BRANCH_NO_LIVE'
  | 'BRANCH_CONFLICT'
  | 'BRANCH_NOT_FOUND'
  | 'BRANCH_DEFAULT_PROTECTED'
  | 'BRANCH_SUPERSEDED'
  | 'BRANCH_INTERRUPTED';

export class BranchError extends Error {
  // `declare`: assigned in the constructor, no class-field emit (own-property order unchanged).
  declare readonly code: BranchErrorCode;

  constructor(code: BranchErrorCode, message: string) {
    super(message);
    this.name = 'BranchError';
    this.code = code;
  }
}

export function defaultBranchName(env: Env = process.env): string {
  return setting('DEFAULT_BRANCH', env) ?? DEFAULT_BRANCH;
}

/** The committed state of a branch, as results report it. */
export interface BranchCurrent {
  generation: number;
  selection: SelectionId;
  codeRelease: CodeReleaseId;
  sourceRevision: string | null;
}

/** Result of select/bootstrap/recover: `noop` and `done` carry the branch's current selection. */
export interface BranchOutcome extends Partial<BranchCurrent> {
  operationId: OperationId | null;
  kind: BranchOperationKind;
  branch: string;
  label: BranchLabel;
  state: BranchOperationState;
  code?: string;
  message?: string;
  /** Readable host name this branch owns after the operation (null: label host only). */
  host?: string | null;
  /** Why no readable host name is owned (taken by another branch, reserved, store failure). */
  hostNote?: string;
}

/** A request refused before any intent was written; `branch` echoes the request (any value). */
export interface BranchFailure {
  operationId: OperationId | null;
  kind: BranchOperationKind | null;
  branch: unknown;
  label: BranchLabel | null;
  state: 'failed';
  code: BranchErrorCode;
  message: string;
}

export type BranchResult = BranchOutcome | BranchFailure;

export interface BranchResolved extends BranchCurrent {
  branch: string;
  label: BranchLabel;
  committedAt: string;
  operation: OperationId;
  /** Set when the branch was deleted (`branch delete`); no host serves it. */
  retired: BranchRetirement | null;
  /** The readable host name the branch owns (`feature-hero` → feature-hero.<previewBaseHost>), or null. */
  host: string | null;
  /** Deployment ordering sequence of the last ordered update/delete (BranchRefRecord.sequence), or null. */
  sequence: number | null;
  sequenceLog: SequenceLogEntry[]; // which deletions recorded a newer sequence (BranchRefRecord.sequence_log)
}

/** A row of `list()`: the branch's committed state, and whether it is the site's default branch. */
export type ListedBranch = BranchResolved & { isDefault: boolean };

/** How many branches `list()` reads from the store at once (each is 1 to 3 store requests). */
const LIST_READS_AT_ONCE = 8;

export interface BranchHistory {
  branch: string;
  label: BranchLabel;
  exists: boolean;
  /** Present when the branch exists: its deletion marker, or null. */
  retired?: BranchRetirement | null;
  selections: Array<{
    selection: SelectionId;
    generation: number;
    codeRelease: CodeReleaseId;
    sourceRevision: string | null;
    parent: SelectionId | null;
    operation: BranchSelectionRecord['operation'];
    createdAt: string;
  }>;
}

export interface BranchManagerOptions {
  settingsDelivery?: import('../publish/settings-activation.js').SettingsDelivery;
  store?: Store;
  dbPath?: string;
  now?: () => Date;
  hooks?: BranchHooks;
  defaultBranch?: string;
  lockWaitMs?: number;
  /** Runs in the transaction that inserts each new intent, on its connection (core links its operation to it). */
  linkIntent?: ((db: DatabaseSync, intentId: string) => void) | null;
  /** Runs inside the state lease before every mutating call (the site's binding check: binding-guard.ts). */
  writeGuard?: (() => Promise<void>) | null;
}

/** A deployment ordering sequence: a positive safe integer. */
export function isDeploySequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export interface BranchManager {
  readonly defaultBranch: string;
  select(request?: SelectRequest): Promise<BranchResult>;
  bootstrap(request?: { branch?: unknown; requestedBy?: string | null }): Promise<BranchResult>;
  /** Retires a branch: its hosts stop serving it; its immutable history and code stay. */
  remove(request?: RemoveRequest): Promise<BranchDeleteResult>;
  recover(): Promise<BranchResult[]>;
  resolve(branch: unknown): Promise<BranchResolved | null>;
  history(branch: string): Promise<BranchHistory>;
  list(): Promise<ListedBranch[]>;
  operations(): BranchIntent[];
  operationHistory(operationId: string): BranchHistoryRow[];
  close(): void;
}

/** The store and state database a branch manager needs, and a valid default branch; TypeError otherwise. */
function requiredOptions(store: Store | undefined, dbPath: string | undefined, defaultBranch: string) {
  if (!store) throw new TypeError('createBranchManager: `store` is required');
  if (!dbPath) throw new TypeError('createBranchManager: `dbPath` is required');
  const problem = branchNameProblem(defaultBranch);
  const named = JSON.stringify(defaultBranch);
  if (problem) throw new TypeError(`createBranchManager: invalid default branch ${named}: ${problem}`);
  return { store, path: dbPath };
}

// Two reads that run at once; when both fail, the first one's error is the one thrown.
async function settledInOrder<A, B>(first: Promise<A>, second: Promise<B>): Promise<[A, B]> {
  const [a, b] = await Promise.allSettled([first, second]);
  if (a.status === 'rejected') throw a.reason;
  if (b.status === 'rejected') throw b.reason;
  return [a.value, b.value];
}

// Branches known to the publisher database (plus the default branch), with
// their committed state from the store. The store has no listing operation;
// listing is a convenience, never delivery authority. Branches are read
// LIST_READS_AT_ONCE at a time, rows in name order; a failure is that of the
// first failing branch by name, as if they were read one after another.
async function listBranches(
  known: () => string[],
  defaultBranch: string,
  resolve: BranchManager['resolve'],
): Promise<ListedBranch[]> {
  // A listed branch, or null when its name or label is not one (BranchError); any other error propagates.
  const listedRow = async (name: string): Promise<ListedBranch | null> => {
    const resolved = await resolve(name).catch((error) => {
      if (error instanceof BranchError) return null;
      throw error;
    });
    return resolved && { ...resolved, isDefault: name === defaultBranch };
  };
  // Read inside the async function: a database failure rejects the list, it never throws synchronously.
  const names = [...new Set(known())].sort();
  const rows = await mapBounded(names, LIST_READS_AT_ONCE, listedRow);
  return rows.filter((row): row is ListedBranch => row !== null);
}

/** Same state lease as the publisher: one writer per state directory, the site's binding checked inside it. */
function lockedDatabase(path: string, options: StateLockOptions, writeGuard: BranchManagerOptions['writeGuard']) {
  const db = openBranchDatabase(path);
  try {
    return { db, lock: guardedLock(createStateLock(db.raw, options), writeGuard) };
  } catch (error) {
    db.close();
    throw error;
  }
}

function branchCommands({
  store: storeOption,
  dbPath,
  now = () => new Date(),
  hooks = {},
  defaultBranch = defaultBranchName(),
  lockWaitMs = 60000,
  linkIntent = null,
  settingsDelivery,
  writeGuard = null,
}: BranchManagerOptions) {
  const { store, path } = requiredOptions(storeOption, dbPath, defaultBranch);
  const { db, lock } = lockedDatabase(path, { waitMs: lockWaitMs, label: 'branches', now }, writeGuard);
  const ts = () => now().toISOString();
  const locked =
    <A extends unknown[], R>(command: string, fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> =>
      lock.run(command, () => fn(...args));

  const newIntent = intentStep({ ts });
  const { drive, recover } = branchCasSteps({ store, db, ts, hooks, linkIntent });
  const { readHostRecord, ownedHost, withHost } = branchHostSteps({ store, ts });
  const shared = { store, defaultBranch, isDeploySequence };
  const { select, bootstrap } = branchSelectSteps({ ...shared, settingsDelivery, newIntent, drive, withHost });
  const remove = createRemove({ ...shared, db: db.raw, ts, newOperationId, readHostRecord });
  return { store, db, lock, locked, defaultBranch, ownedHost, select, bootstrap, remove, recover };
}

export async function createBranchManager(options: BranchManagerOptions = {}): Promise<BranchManager> {
  const commands = branchCommands(options);
  const { store, db, lock, locked, defaultBranch, ownedHost, select, bootstrap, remove, recover } = commands;

  async function resolve(branch: unknown): Promise<BranchResolved | null> {
    const problem = branchNameProblem(branch);
    if (problem !== null || typeof branch !== 'string')
      throw new BranchError('BRANCH_NAME_INVALID', `Invalid branch name ${JSON.stringify(branch)}: ${problem}.`);
    const label = branchLabel(branch);
    const found = await readBranchRef(store, label);
    if (!found) return null;
    if (found.ref.branch !== branch) {
      throw new BranchError(
        'BRANCH_LABEL_COLLISION',
        `Label ${label} already belongs to branch ${JSON.stringify(found.ref.branch)}.`,
      );
    }
    // Both depend on the ref only: read at once; a failure of the selection is reported first.
    const [head, host] = await settledInOrder(
      readSelection(store, label, found.ref.selection),
      found.ref.retired ? Promise.resolve(null) : ownedHost(branch),
    );
    return {
      branch,
      label,
      ...current(found.ref, head),
      committedAt: found.ref.committed_at,
      operation: found.ref.operation,
      retired: found.ref.retired ?? null,
      host,
      sequence: typeof found.ref.sequence === 'number' ? found.ref.sequence : null,
      sequenceLog: found.ref.sequence_log ?? [],
    };
  }

  async function history(branch: string): Promise<BranchHistory> {
    const resolved = await resolve(branch);
    if (!resolved) return { branch, label: branchLabel(branch), exists: false, selections: [] };
    const chain = await committedHistory(store, resolved.label);
    return {
      branch,
      label: resolved.label,
      exists: true,
      retired: resolved.retired,
      selections: chain.map(({ selection, record, generation }) => ({
        selection,
        generation,
        codeRelease: record.code_release,
        sourceRevision: record.source_revision,
        parent: record.parent,
        operation: record.operation,
        createdAt: record.created_at,
      })),
    };
  }

  return {
    defaultBranch,
    select: locked('branch update', select),
    bootstrap: locked('branch bootstrap', bootstrap),
    remove: locked('branch delete', remove),
    recover: locked('branch recover', recover),
    resolve,
    history,
    list: () => listBranches(() => [defaultBranch, ...db.knownBranches()], defaultBranch, resolve),
    operations: () => db.operations(),
    operationHistory: (operationId: string) => db.history(operationId),
    close: () => {
      lock.dispose();
      db.close();
    },
  };
}
