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
  /** The submission: the page made it when the button was pressed. */
  id: string;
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

/** What the dialog shows; `seen` names it for the decision. */
export interface DetailsNumbers {
  seen: string;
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

/** What the server knows of one submission; null: nothing. */
export const readDecision = (api: AdminApi, site: string, id: string) =>
  api.operationDetails<{ decision: DetailsDecision | null }>(site, `/decisions/${id}`);

/** A choice, with a name of its own: the same one, sent again, is not carried out again. */
export type Submission = Pick<DetailsDecision, 'id' | 'choice'>;

/** 32 hexadecimal digits. (`crypto.randomUUID` is missing on an address without https.) */
export const newSubmission = (choice: DetailsChoice): Submission => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return { id: Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''), choice };
};

/** Approves the choice about `numbers`; refused when what it rests on changed since. */
export const decide = (api: AdminApi, site: string, submission: Submission, numbers: DetailsNumbers) =>
  api.operationDetails<{ approved: true }>(site, '/decision', {
    ...submission,
    seen: numbers.seen,
    basis: numbers.basis,
    scannedAt: numbers.report.scannedAt,
  });
