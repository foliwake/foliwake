// The select and bootstrap operations of the branch manager, moved from index.ts: request checks against the
// committed branch ref, then an intent driven through the CAS state machine (branch-cas.ts), then the readable host.
import { type CodeReleaseId, type SiteReleaseRecord, optionalPropertyOf, trustRecord } from '../publish/records.js';
import { storeFailure } from '../publish/told-failure.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { supersededMessage } from './deletion.js';
import { type SelectRequest, expectationProblem } from './requests.js';
import {
  type BranchLabel,
  type FoundBranchRef,
  SOURCE_REVISION_PATTERN,
  branchLabel,
  branchNameProblem,
  isBranchCodeId,
  readBranchRef,
  readSelection,
} from '@foliwake/release-formats/branches';
import type { branchCasSteps } from './branch-cas.js';
import { type intentStep, baseOf, current, failure } from './branch-intent.js';
import type { BranchOutcome, BranchResult } from './index.js';

/** What select and bootstrap read from the branch manager. */
export interface SelectCore {
  store: Store;
  defaultBranch: string;
  isDeploySequence: (value: unknown) => value is number;
  newIntent: ReturnType<typeof intentStep>;
  drive: ReturnType<typeof branchCasSteps>['drive'];
  withHost: (result: BranchResult) => Promise<BranchResult>;
}

export function branchSelectSteps(core: SelectCore) {
  const requirePrepared = requirePreparedStep(core);
  const select = selectStep({ ...core, requirePrepared });
  const bootstrap = bootstrapStep(core);
  return { select, bootstrap };
}

function requirePreparedStep(core: Pick<SelectCore, 'store'>) {
  const { store } = core;

  async function requirePrepared(codeRelease: CodeReleaseId): Promise<boolean> {
    const result = await store.get(`code-releases/${codeRelease}.json`);
    if (result.status !== 'ok') return false;
    try {
      return optionalPropertyOf(JSON.parse(result.body.toString('utf8')), 'schema') === 'code-release/1';
    } catch {
      return false;
    }
  }

  return requirePrepared;
}

function selectStep(core: SelectCore & { requirePrepared: ReturnType<typeof requirePreparedStep> }) {
  const { store, isDeploySequence, newIntent, drive, withHost, requirePrepared } = core;
  async function select({
    branch,
    codeRelease,
    sourceRevision,
    requestedBy,
    sequence,
    expectSelection,
  }: SelectRequest = {}): Promise<BranchResult> {
    const problem = branchNameProblem(branch);
    if (problem !== null || typeof branch !== 'string')
      return failure(branch, 'BRANCH_NAME_INVALID', `Invalid branch name ${JSON.stringify(branch)}: ${problem}.`);
    if (sequence !== undefined && sequence !== null && !isDeploySequence(sequence)) {
      return failure(
        branch,
        'BRANCH_REQUEST_INVALID',
        `Invalid sequence ${JSON.stringify(sequence)}; expected a positive integer.`,
      );
    }
    const ordered = isDeploySequence(sequence) ? sequence : undefined;
    if (!isBranchCodeId(codeRelease)) {
      return failure(branch, 'BRANCH_REQUEST_INVALID', `Invalid code release ID ${JSON.stringify(codeRelease)}.`);
    }
    if (typeof sourceRevision !== 'string' || !SOURCE_REVISION_PATTERN.test(sourceRevision)) {
      return failure(
        branch,
        'BRANCH_REQUEST_INVALID',
        `Invalid source revision ${JSON.stringify(sourceRevision)}; expected git:<full commit SHA>.`,
      );
    }
    const label = branchLabel(branch);
    let found: FoundBranchRef | null;
    try {
      if (!(await requirePrepared(codeRelease))) {
        return failure(
          branch,
          'BRANCH_CODE_NOT_PREPARED',
          `Code release ${codeRelease} has not been prepared (code-releases/${codeRelease}.json is missing).`,
        );
      }
      found = await readBranchRef(store, label);
      if (found && found.ref.branch !== branch) {
        return failure(
          branch,
          'BRANCH_LABEL_COLLISION',
          `Label ${label} already belongs to branch ${JSON.stringify(found.ref.branch)}.`,
        );
      }
      // The explicit expectation first: a matching target is no reason to accept a stale view.
      const unexpected = expectationProblem(branch, found?.ref ?? null, expectSelection);
      if (unexpected) return failure(branch, 'BRANCH_CONFLICT', unexpected);
      const stored = typeof found?.ref.sequence === 'number' ? found.ref.sequence : undefined;
      if (found && !found.ref.retired) {
        const noop = await sameSelection(store, found, label, branch, codeRelease, sourceRevision, ordered, stored);
        if (noop) return withHost(noop);
      }
      if (found && ordered !== undefined && stored !== undefined && ordered <= stored) {
        return failure(branch, 'BRANCH_SUPERSEDED', supersededMessage(branch, ordered, stored));
      }
    } catch (error) {
      if (error instanceof StoreError) return failure(branch, 'BRANCH_STORE_FAILED', storeFailure(error));
      throw error;
    }
    // A retired branch is revived: base = the retired ref, parent = its head.
    const carried = typeof found?.ref.sequence === 'number' ? found.ref.sequence : undefined;
    const intent = newIntent('branch_select', {
      branch,
      label,
      requestedBy,
      base: baseOf(found),
      codeRelease,
      sourceRevision,
      sequence: ordered,
      carriedSequence: carried,
    });
    return withHost(await drive(intent, { fresh: true }));
  }
  return select;
}

function bootstrapStep(core: SelectCore) {
  const { store, defaultBranch, newIntent, drive, withHost } = core;

  // Seeds the default branch from the current live code release, once.
  async function bootstrap({
    branch = defaultBranch,
    requestedBy,
  }: { branch?: unknown; requestedBy?: string | null } = {}): Promise<BranchResult> {
    const problem = branchNameProblem(branch);
    if (problem !== null || typeof branch !== 'string')
      return failure(branch, 'BRANCH_NAME_INVALID', `Invalid branch name ${JSON.stringify(branch)}: ${problem}.`);
    const label = branchLabel(branch);
    let codeRelease: CodeReleaseId;
    let sourceRevision: string | null;
    try {
      const found = await readBranchRef(store, label);
      if (found) {
        if (found.ref.branch !== branch) {
          return failure(
            branch,
            'BRANCH_LABEL_COLLISION',
            `Label ${label} already belongs to branch ${JSON.stringify(found.ref.branch)}.`,
          );
        }
        if (found.ref.retired) {
          return failure(
            branch,
            'BRANCH_CONFLICT',
            `Branch ${branch} was deleted; select code for it with branch update.`,
          );
        }
        const head = await readSelection(store, label, found.ref.selection);
        return withHost({
          operationId: null,
          kind: 'branch_bootstrap',
          branch,
          label,
          state: 'noop',
          message: `Branch ${branch} already exists; bootstrap runs only once.`,
          ...current(found.ref, head),
        });
      }
      const liveRef = await store.get('refs/live.json');
      if (liveRef.status !== 'ok')
        return failure(branch, 'BRANCH_NO_LIVE', 'refs/live.json does not exist; run init first.');
      const srId = trustRecord('site-ref', JSON.parse(liveRef.body.toString('utf8'))).site_release;
      const sr = await store.get(`site-releases/${srId}.json`);
      if (sr.status !== 'ok') throw new StoreError('integrity', `site-releases/${srId}.json is missing`);
      const record = trustRecord('site-release', JSON.parse(sr.body.toString('utf8')));
      codeRelease = record.code_release;
      sourceRevision = await liveSourceRevision(store, record, codeRelease);
    } catch (error) {
      if (error instanceof StoreError) return failure(branch, 'BRANCH_STORE_FAILED', storeFailure(error));
      throw error;
    }
    const intent = newIntent('branch_bootstrap', {
      branch,
      label,
      requestedBy,
      base: baseOf(null),
      codeRelease,
      sourceRevision,
    });
    return withHost(await drive(intent, { fresh: true }));
  }

  return bootstrap;
}

// The select request's target is already the branch's head: a noop (null: select it).
async function sameSelection(
  store: Store,
  found: FoundBranchRef,
  label: BranchLabel,
  branch: string,
  codeRelease: CodeReleaseId,
  sourceRevision: string,
  ordered: number | undefined,
  stored: number | undefined,
): Promise<BranchOutcome | null> {
  const head = await readSelection(store, label, found.ref.selection);
  const same = head.code_release === codeRelease && head.source_revision === sourceRevision;
  // Unordered: same target = noop. Ordered: noop only for the same
  // sequence (a re-run); a newer sequence re-selects to record it.
  if (same && (ordered === undefined || ordered === stored)) {
    const noop: BranchOutcome = {
      operationId: null,
      kind: 'branch_select',
      branch,
      label,
      state: 'noop',
      message: `${branch} already selects ${codeRelease}.`,
      ...current(found.ref, head),
    };
    return noop;
  }
  return null;
}

// Content-only releases do not repeat the code's source revision: walk the
// committed live chain back to the newest release with this code that
// records one (init, promotion or code rollback). Null only when no
// committed release recorded it (a migration committed without a revision).
async function liveSourceRevision(
  store: Store,
  record: SiteReleaseRecord,
  codeRelease: CodeReleaseId,
): Promise<string | null> {
  let sourceRevision: string | null = null;
  for (let current = record, guard = 0; current && guard < 10000; guard += 1) {
    if (current.code_release === codeRelease && typeof current.source_revision === 'string') {
      sourceRevision = current.source_revision;
      break;
    }
    if (!current.parent) break;
    const parent = await store.get(`site-releases/${current.parent}.json`);
    if (parent.status !== 'ok') throw new StoreError('integrity', `site-releases/${current.parent}.json is missing`);
    current = trustRecord('site-release', JSON.parse(parent.body.toString('utf8')));
  }
  return sourceRevision;
}
