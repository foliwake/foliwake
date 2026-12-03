// Intents and results of branch operations, moved from index.ts: the intent with the exact selection record and
// ref body fixed before any write (so a resend is byte-identical), its base, and the results the operations report.
import { randomBytes } from 'node:crypto';

import type { CodeReleaseId, OperationId } from '../publish/records.js';
import { canonicalBytes } from '../shared/canonical.js';
import type { BranchBase, BranchIntent } from './db.js';
import type {
  BranchLabel,
  BranchOperationKind,
  BranchRefRecord,
  BranchSelectionRecord,
  FoundBranchRef,
  SelectionId,
} from '@foliwake/release-formats/branches';
import type { BranchCurrent, BranchErrorCode, BranchFailure, BranchOutcome } from './index.js';

export const newOperationId = (): OperationId => `op_${randomBytes(16).toString('hex')}`;
const newSelectionId = (): SelectionId => `sel_${randomBytes(16).toString('hex')}`;

// ------------------------------------------------------------ results

export const failure = (
  branch: unknown,
  code: BranchErrorCode,
  message: string,
  intent: BranchIntent | null = null,
): BranchFailure => ({
  operationId: intent?.operation_id ?? null,
  kind: intent?.kind ?? null,
  branch,
  label: intent?.label ?? null,
  state: 'failed',
  code,
  message,
});

export function outcome(
  intent: BranchIntent,
  extra: Partial<BranchCurrent> & { message?: string } = {},
): BranchOutcome {
  const out: BranchOutcome = {
    operationId: intent.operation_id,
    kind: intent.kind,
    branch: intent.branch,
    label: intent.label,
    state: intent.state,
  };
  if (intent.state === 'done') {
    Object.assign(out, {
      generation: intent.target.generation,
      selection: intent.target.selection,
      codeRelease: intent.target.code_release,
      sourceRevision: intent.target.source_revision,
    });
  }
  if (intent.error_code) out.code = intent.error_code;
  if (intent.message) out.message = intent.message;
  return { ...out, ...extra };
}

export function current(ref: BranchRefRecord, record: BranchSelectionRecord): BranchCurrent {
  return {
    generation: ref.generation,
    selection: ref.selection,
    codeRelease: record.code_release,
    sourceRevision: record.source_revision,
  };
}

export const baseOf = (found: FoundBranchRef | null): BranchBase =>
  found
    ? {
        generation: found.ref.generation,
        selection: found.ref.selection,
        ref_token: found.token,
        ...(found.ref.retired ? { retired_by: found.ref.retired.operation } : {}),
        ...(found.ref.sequence_log ? { sequence_log: found.ref.sequence_log } : {}),
      }
    : { generation: 0, selection: null, ref_token: null };

// ------------------------------------------------------------ intents

export type NewIntent = {
  branch: string;
  label: BranchLabel;
  requestedBy: string | null | undefined;
  base: BranchBase;
  codeRelease: CodeReleaseId;
  sourceRevision: string | null;
  sequence?: number | undefined;
  carriedSequence?: number | undefined;
};

export function intentStep(core: { ts: () => string }) {
  const { ts } = core;

  function newIntent(
    kind: BranchOperationKind,
    { branch, label, requestedBy, base, codeRelease, sourceRevision, sequence, carriedSequence }: NewIntent,
  ): BranchIntent {
    const operationId = newOperationId();
    const selection = newSelectionId();
    const at = ts();
    const selectionRecord: BranchSelectionRecord = {
      schema: 'branch-selection/1',
      branch,
      code_release: codeRelease,
      source_revision: sourceRevision,
      parent: base.selection,
      operation: { id: operationId, kind },
      created_at: at,
    };
    const refRecord: BranchRefRecord = {
      schema: 'branch-ref/1',
      branch,
      generation: base.generation + 1,
      selection,
      operation: operationId,
      committed_at: at,
    };
    // An unordered (manual) update keeps the recorded sequence, so a delayed
    // older run still cannot overwrite what the manual update selected.
    const refSequence = sequence ?? carriedSequence;
    if (refSequence !== undefined) refRecord.sequence = refSequence;
    return {
      operation_id: operationId,
      kind,
      branch,
      label,
      requested_by: requestedBy ?? null,
      base,
      target: {
        generation: base.generation + 1,
        selection,
        code_release: codeRelease,
        source_revision: sourceRevision,
      },
      selection_record: selectionRecord,
      // Exact CAS body, fixed before any write so a resend is byte-identical.
      ref_body: canonicalBytes(refRecord).toString('utf8'),
      ...(sequence !== undefined ? { sequence } : {}),
      state: 'requested',
    };
  }

  return newIntent;
}
