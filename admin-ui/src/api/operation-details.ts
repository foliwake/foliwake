// The long lists of old operations, for the installation's owner (src/admin/operation-details.ts).
import type { AdminApi } from './client';

/** Days, or everything is kept. */
export type KeepDays = number | 'forever';

export interface DetailsApproval {
  keepDays: KeepDays;
  by: string;
  at: string;
}

type Counts = Record<'previews' | 'publications' | 'syncs', number>;

/** One removal, as the journal of the site has it. */
export interface DetailsCleaning extends Counts {
  startedAt: string;
  bytes: number;
  /** `done`, or why it stopped early; null: it still runs, or its process is gone. */
  ended: string | null;
}

export type FinishableOperation =
  { kind: 'operation'; id: string } | { kind: 'commit'; id: string; of: 'live' | 'preview' };

export interface DetailsProblem {
  /** `unclear`: something is damaged or unknown. `waiting`: the site was busy or unfinished for a week. */
  kind: 'unclear' | 'waiting';
  since: string | null;
  operation: string | null;
  reason: string;
  finish: FinishableOperation | null;
}

export interface OperationDetailsView {
  keepDays: { value: KeepDays };
  approval: DetailsApproval | null;
  lastCleaning: DetailsCleaning | null;
  due: { operations: number; bytes: number } | null;
  startsAt: string | null;
  problem: DetailsProblem | null;
  /** A removal that was asked for here runs now. */
  isRemoving: boolean;
}

/** What the dialog shows; `seen` names it for the decision. */
export interface DetailsNumbers {
  seen: string;
  report: {
    keepDays: { value: KeepDays };
    cutOff: string | null;
    approval: DetailsApproval | null;
    removable: Record<keyof Counts, { operations: number; bytes: number }>;
    blocked: { first: Array<{ operation: string | null; detail: string }> } | null;
    scannedAt: string;
  };
}

export type DetailsChoice = 'remove' | 'keep';

export const readDetails = (api: AdminApi, site: string) => api.operationDetails<OperationDetailsView>(site, '');

export const readNumbers = (api: AdminApi, site: string) => api.operationDetails<DetailsNumbers>(site, '/numbers');

/** Approves what `numbers` showed; refused when anything changed since. */
export const decide = (api: AdminApi, site: string, choice: DetailsChoice, numbers: DetailsNumbers) =>
  api.operationDetails<{ approved: true }>(site, '/decision', {
    choice,
    seen: numbers.seen,
    scannedAt: numbers.report.scannedAt,
  });
