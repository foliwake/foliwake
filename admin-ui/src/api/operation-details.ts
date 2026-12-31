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
  id: string;
  batches: number;
  startedAt: string;
  bytes: number;
  /** `done`, or why it stopped early; null: it still runs, or its process is gone. */
  ended: string | null;
  endedAt: string | null;
}

export type FinishableOperation =
  { kind: 'operation'; id: string } | { kind: 'commit'; id: string; of: 'live' | 'preview' };

export interface DetailsProblem {
  /**
   * `unclear`: something is damaged or unknown. `waiting`: the site was busy or unfinished for a week. `held`: the
   * server's clock has no steady week. `locked`: a process on another computer has the site, or had it.
   */
  kind: 'unclear' | 'waiting' | 'held' | 'locked';
  since: string | null;
  /** The look of the server that met it; null: it is so now. */
  seenAt: string | null;
  operation: string | null;
  reason: string;
  finish: FinishableOperation | null;
}

/** What the server counted when it last looked: true then, by the setting of then. */
export interface DetailsDue {
  operations: number;
  bytes: number;
  at: string;
  keepDays: KeepDays;
  /** What kept the lists from going at that time. */
  obstacle: { operation: string | null; reason: string } | null;
}

export type DetailsChoice = 'remove' | 'keep';

/** A decision that the server carries out, or how the last one ended. */
export interface DetailsDecision {
  choice: DetailsChoice;
  since: string;
  /** `asked`: nothing is approved yet. `approved`: the choice holds, and the lists go now. */
  step: 'asked' | 'approved' | 'ended';
  /** `isApproved` null: nobody knows. `text`: why it was not approved. */
  end: { isApproved: boolean | null; text: string | null } | null;
}

export interface OperationDetailsView {
  /** The site, its setting and its approval in one: another one than the numbers have means that they are old. */
  basis: string | null;
  keepDays: { value: KeepDays };
  approval: DetailsApproval | null;
  lastCleaning: DetailsCleaning | null;
  due: DetailsDue | null;
  startsAt: string | null;
  problem: DetailsProblem | null;
  decision: DetailsDecision | null;
}

/** What the dialog shows. */
export interface DetailsNumbers {
  /** Good for one decision about these numbers. */
  id: string;
  basis: string;
  /** False: nothing can be decided, for the database is missing or may be another site's. */
  isOwnDatabase: boolean;
  report: {
    keepDays: { value: KeepDays };
    cutOff: string | null;
    approval: DetailsApproval | null;
    removable: Record<keyof Counts, { operations: number; bytes: number }>;
    blocked: { first: Array<{ operation: string | null; detail: string }> } | null;
    scannedAt: string;
  };
}

export const readDetails = (api: AdminApi, site: string) => api.operationDetails<OperationDetailsView>(site, '');

export const readNumbers = (api: AdminApi, site: string) => api.operationDetails<DetailsNumbers>(site, '/numbers', {});

/** A choice about the numbers with this ID. */
export interface Submission {
  id: string;
  choice: DetailsChoice;
}

/** What became of a submission; null: the server does not know. */
export const readDecision = (api: AdminApi, site: string, { id, choice }: Submission) =>
  api.operationDetails<{ decision: DetailsDecision | null }>(site, `/decisions/${id}/${choice}`);

/** Approves the choice about the numbers; refused when what it rests on changed since. */
export const decide = (api: AdminApi, site: string, submission: Submission) =>
  api.operationDetails<{ approved: true }>(site, '/decision', submission);
