// Which finished operations may lose their long lists (removable-lists.ts), as a pure function of what the state
// database says about them. The operations themselves always stay.
//
// The whole site is left alone while anything is unfinished or unclear (blockersOf). Otherwise an operation keeps its
// lists while it is young, while a cache refresh of it is pending, and while it made the newest release of a channel.
import type { BranchOperationKind } from '@foliwake/release-formats/branches';

import type { BranchOperationState } from '../../branches/db.js';
import type { OperationState as CoreState } from '../../core/operations/schemas.js';
import { OPERATION_KINDS } from '../../core/operations/schemas.js';
import type { OperationKind, OperationState } from '../../publish/db.js';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** The tables of operations: core's, the publisher's, and that of the branch manager. */
export type OperationTableName = 'core_operations' | 'operations' | 'branch_operations';

/** The operations that have lists, as a report counts them. */
export type Group = 'previews' | 'publications' | 'syncs';

export interface OperationFact {
  table: OperationTableName;
  id: string;
  kind: string;
  state: string;
  /** When it last changed or finished (ms). */
  at: number;
  /** What its reference write named; null: it names none. */
  release: { channel: string; generation: number } | null;
  /** Bytes of the body that holds its lists, whole. */
  size: number;
  /** Bytes that its row would lose, net; 0: nothing to gain. */
  saved: number;
}

export type BlockerReason =
  'unfinished' | 'unknown-state' | 'unknown-kind' | 'unreadable' | 'other-site' | 'missing-evidence';

/** Why nothing of a site may be removed now. */
export interface Blocker {
  reason: BlockerReason;
  /** The operation it is about; null: the state as a whole. */
  operation: string | null;
  detail: string;
}

/** Whether time does not help: something is damaged, missing or unknown, not only unfinished. */
export const isUncertain = ({ reason }: Blocker): boolean => reason !== 'unfinished';

/** The first reason that holds, in this order. `unclear`: unfinished, or in a state this version does not know. */
export const KEPT_REASONS = ['unclear', 'young', 'refresh', 'newest'] as const;
export type KeptReason = (typeof KEPT_REASONS)[number];

export interface RuleInput {
  facts: readonly OperationFact[];
  /** Operations with a pending cache refresh, or linked to an operation whose delivery is pending. */
  waiting: ReadonlySet<string>;
  now: number;
}

export interface Decision {
  removable: OperationFact[];
  kept: Record<KeptReason, OperationFact[]>;
}

type Progress = 'open' | 'ended' | 'committed' | 'refreshing';

// Records over the union types: a new state or kind does not compile until somebody decides about it here.
const CORE_STATES: Record<CoreState, Progress> = {
  queued: 'open',
  running: 'open',
  unknown: 'open',
  succeeded: 'ended',
  failed: 'ended',
  cancelled: 'ended',
};
const PUBLISHER_STATES: Record<OperationState, Progress> = {
  requested: 'open',
  prepared: 'open',
  rebasing: 'open',
  commit_pending: 'open',
  commit_unknown: 'open',
  committed: 'refreshing',
  invalidation_pending: 'refreshing',
  done: 'committed',
  failed: 'ended',
  conflict: 'ended',
  superseded: 'ended',
  noop: 'ended',
};
const BRANCH_STATES: Record<BranchOperationState, Progress> = {
  requested: 'open',
  commit_pending: 'open',
  commit_unknown: 'open',
  done: 'ended',
  failed: 'ended',
  noop: 'ended',
};
const STATES: Record<OperationTableName, Readonly<Record<string, Progress>>> = {
  core_operations: CORE_STATES,
  operations: PUBLISHER_STATES,
  branch_operations: BRANCH_STATES,
};

const PUBLISHER_KINDS: Record<OperationKind, { group: Group; writesReference: boolean }> = {
  preview: { group: 'previews', writesReference: true },
  content_publish: { group: 'publications', writesReference: true },
  unpublish: { group: 'publications', writesReference: true },
  collection_withdraw: { group: 'publications', writesReference: true },
  rollback_full: { group: 'publications', writesReference: true },
  rollback_code: { group: 'publications', writesReference: true },
  code_release: { group: 'publications', writesReference: true },
  site_migration: { group: 'publications', writesReference: true },
  code_prepare: { group: 'publications', writesReference: false },
  recovery_purge: { group: 'publications', writesReference: false },
};
const BRANCH_KINDS: Record<BranchOperationKind, true> = { branch_select: true, branch_bootstrap: true };

const KINDS: Record<OperationTableName, ReadonlySet<string>> = {
  core_operations: new Set(OPERATION_KINDS),
  operations: new Set(Object.keys(PUBLISHER_KINDS)),
  branch_operations: new Set(Object.keys(BRANCH_KINDS)),
};

const isPublisherKind = (kind: string): kind is OperationKind => Object.hasOwn(PUBLISHER_KINDS, kind);

function progressOf({ table, state }: OperationFact): Progress | null {
  const states = STATES[table];
  return Object.hasOwn(states, state) ? (states[state] ?? null) : null;
}

/** The group of an operation that can have lists; null: its kind has none. */
export function groupOf({ table, kind }: Pick<OperationFact, 'table' | 'kind'>): Group | null {
  if (table === 'core_operations') return kind === 'sync' ? 'syncs' : null;
  return table === 'operations' && isPublisherKind(kind) ? PUBLISHER_KINDS[kind].group : null;
}

const hasCommitted = (progress: Progress | null): boolean => progress === 'committed' || progress === 'refreshing';

/** A stored value as a message shows it: short, and without control characters. */
export const shown = (value: unknown): string => JSON.stringify(String(value).slice(0, 80));

function blockerOf(fact: OperationFact): Blocker | null {
  const blocked = (reason: BlockerReason, detail: string): Blocker => ({ reason, operation: fact.id, detail });
  const progress = progressOf(fact);
  if (!KINDS[fact.table].has(fact.kind)) {
    return blocked('unknown-kind', `its kind ${shown(fact.kind)} is not known to this version`);
  }
  if (progress === null) return blocked('unknown-state', `its state ${shown(fact.state)} is not known to this version`);
  if (progress === 'open') return blocked('unfinished', `${fact.kind} is not finished (${fact.state})`);
  const needsRelease = isPublisherKind(fact.kind) && PUBLISHER_KINDS[fact.kind].writesReference;
  if (fact.table === 'operations' && hasCommitted(progress) && needsRelease && fact.release === null) {
    return blocked('missing-evidence', 'it does not say which release it made');
  }
  return null;
}

/** Everything that is unfinished or unclear: with one of these, nothing of the site is removed. */
export function blockersOf(facts: readonly OperationFact[]): Blocker[] {
  return facts.flatMap((fact) => blockerOf(fact) ?? []);
}

/** The highest generation of each channel. A failed operation can name a higher one that never came to be. */
function newestGenerations(facts: readonly OperationFact[]): Map<string, number> {
  const newest = new Map<string, number>();
  for (const fact of facts) {
    if (fact.release === null || !hasCommitted(progressOf(fact))) continue;
    const { channel, generation } = fact.release;
    newest.set(channel, Math.max(generation, newest.get(channel) ?? generation));
  }
  return newest;
}

const isNewest = ({ release }: OperationFact, newest: ReadonlyMap<string, number>): boolean =>
  release !== null && release.generation === newest.get(release.channel);

/** The operations that made the newest release of a channel. */
export function newestOf(facts: readonly OperationFact[]): OperationFact[] {
  const newest = newestGenerations(facts);
  return facts.filter((fact) => isNewest(fact, newest) && hasCommitted(progressOf(fact)));
}

/** Tells of an operation why it keeps its lists for now, when each keeps them for `keepDays`; null: they may go. */
export function keptReasonOf(
  { facts, waiting, now }: RuleInput,
  keepDays: number,
): (fact: OperationFact) => KeptReason | null {
  const newest = newestGenerations(facts);
  return (fact) => {
    const progress = progressOf(fact);
    if (progress === null || progress === 'open') return 'unclear';
    if (now - fact.at < keepDays * DAY_MS) return 'young';
    if (progress === 'refreshing' || waiting.has(fact.id)) return 'refresh';
    return isNewest(fact, newest) && hasCommitted(progress) ? 'newest' : null;
  };
}

/** Whether there is something to remove from it, whatever the rule says. */
export const hasLists = (fact: OperationFact): boolean => fact.saved > 0 && groupOf(fact) !== null;

/** What of the operations with lists may go when each keeps them for `keepDays`, and why the others keep them. */
export function decide(input: RuleInput, keepDays: number): Decision {
  const reasonFor = keptReasonOf(input, keepDays);
  const decision: Decision = { removable: [], kept: { unclear: [], young: [], refresh: [], newest: [] } };
  for (const fact of input.facts) {
    if (!hasLists(fact)) continue;
    const reason = reasonFor(fact);
    (reason === null ? decision.removable : decision.kept[reason]).push(fact);
  }
  return decision;
}
