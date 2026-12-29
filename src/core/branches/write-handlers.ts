// The work of `branches.update`, `branches.remove` and `branches.bootstrap`. An update from a
// commit has two steps, each with its own state: `prepare` (the publisher's code release, linked
// as its intent) and `select` (the branch manager's selection, linked as its intent).
import type { BranchManager, BranchResult } from '../../branches/index.js';
import type { BranchDeleteResult } from '../../branches/requests.js';
import { openSiteContext } from '../../operations/site-content.js';
import type { PublishResult } from '../../publish/index.js';
import { branchPreviewUrl, siteBranchUrl } from '../../sites/branch-urls.js';
import { refusal } from '../errors.js';
import { type OperationResult, operationResult } from '../operation-result.js';
import { engineError } from '../operations/engine-errors.js';
import type { Handler, WorkContext } from '../operations/executor.js';
import type { Step } from '../operations/schemas.js';
import { type Outcome, unsettledDeletions } from '../operations/table.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { withSiteCheckout } from '../code/checkout.js';
import { ensureRevision } from '../code/fetch-revision.js';
import { type BranchResultCore, branchBootstrapInput, branchRemoveInput, branchUpdateInput } from './write-schemas.js';

type Expect = { sequence: number } | { selection: string | null };

const expectArgs = (expect: Expect) => ('sequence' in expect ? { sequence: expect.sequence } : { expectSelection: expect.selection });

const COMMIT_UNKNOWN = { code: 'COMMIT_UNKNOWN', category: 'unavailable', retryable: true, message: 'Whether this branch change committed is not known yet; run recovery.' } as const;

/** The branch manager of the site, its binding checked; each new intent linked to the operation. */
async function withBranches<T>(work: WorkContext, use: (branches: BranchManager) => Promise<T>): Promise<T> {
  const ctx = await openSiteContext(await credentialedSite(work.runtime, work.site.id));
  try {
    const branches = await ctx.openBranches({ requireBinding: true, linkIntent: (db, intentId) => work.linkBranchIntent(db, intentId) });
    try {
      return await use(branches);
    } finally {
      branches.close();
    }
  } finally {
    ctx.close();
  }
}

const EMPTY = { label: null, code: null, message: null, generation: null, selection: null, codeRelease: null, sourceRevision: null, host: null, hostNote: null, releasedHost: null, previewUrl: null, siteBranchUrl: null, prepared: null };

/** The engine's branch answer as the operation's result: free text scrubbed, addresses from the settings. */
function branchResult(work: WorkContext, answer: BranchResult | BranchDeleteResult, prepared: OperationResult | null): BranchResultCore {
  const scrub = scrubberFor(work.site.privateValues);
  // The three answers share their field names; each has some of them.
  const fields: Partial<Record<string, unknown>> = { ...answer };
  const text = (value: unknown): string | null => (typeof value === 'string' ? scrub(value) : null);
  const message = (value: unknown): string | null => (typeof value === 'string' ? messageScrub(scrub)(value) : null);
  const label = answer.label ?? null;
  const host = typeof fields.host === 'string' ? fields.host : null;
  const shown = (answer.state === 'done' || answer.state === 'noop') && !('releasedHost' in answer) && label !== null;
  return {
    ...EMPTY,
    branch: String(answer.branch),
    label,
    state: answer.state,
    code: text(fields.code),
    message: message(fields.message),
    generation: typeof fields.generation === 'number' ? fields.generation : null,
    selection: text(fields.selection),
    codeRelease: text(fields.codeRelease),
    sourceRevision: text(fields.sourceRevision),
    host,
    hostNote: message(fields.hostNote),
    releasedHost: text(fields.releasedHost),
    previewUrl: shown ? branchPreviewUrl(work.settings, host ?? label) : null,
    siteBranchUrl: shown ? siteBranchUrl(work.settings, label, host) : null,
    prepared,
  };
}

/** Engine state to operation state: done and noop succeed, failed fails with its code, anything else is not known yet. */
export function branchOutcome(result: BranchResultCore, steps?: Step[]): Outcome {
  const extra = steps ? { steps } : {};
  if (result.state === 'done' || result.state === 'noop') return { state: 'succeeded', result, ...extra };
  if (result.state === 'failed') return { state: 'failed', result, error: engineError(result.code ?? 'BRANCH_FAILED', result.message ?? 'The branch was not changed.'), ...extra };
  return { state: 'unknown', result, error: COMMIT_UNKNOWN, ...extra };
}

/** The commit a prepared code release was made from, as the publisher recorded it: exactly one, or a refusal. */
async function provenanceOf(work: WorkContext, code: string): Promise<string> {
  const reader = await work.runtime.openStatusReader(work.site.id);
  let known: string[];
  try {
    known = [...new Set((await reader.status()).operations.filter((row) => row.code_release === code && row.source_revision).map((row) => String(row.source_revision)))];
  } finally {
    reader.close();
  }
  if (known.length === 1) return known[0];
  throw refusal('BRANCH_PROVENANCE_UNKNOWN', 'refused', known.length ? 'This code release was prepared from several commits; name one, or prepare it again from that commit.' : 'No commit is recorded for this code release here; prepare it first.');
}

const gitRevisionOf = (revision: string): string => (revision.startsWith('git:') ? revision : `git:${revision}`);

type Prepared = { engine: PublishResult; result: OperationResult };

async function prepare(work: WorkContext, branch: string, rev: string): Promise<Prepared> {
  const sha = await ensureRevision(work.runtime, work.site, rev, { branch }, work.settings); // a commit of that branch
  const publisher = await work.runtime.openPublisher(work.site.id, {
    linkIntent: (db, intent) => work.linkIntent(db, intent.operation_id),
    checkout: work.settings,
  });
  try {
    const engine = await publisher.prepareCode({ rev: sha, requestedBy: work.principal });
    const result = operationResult({ ...engine, diagnostics: [...(engine.diagnostics ?? []), ...(engine.warnings ?? [])] }, { scrub: scrubberFor(work.site.privateValues), live: false });
    return { engine, result };
  } finally {
    publisher.close();
  }
}

export const branchUpdateHandler: Handler = async (work) => {
  const { branch, from, expect } = branchUpdateInput.parse(work.input);
  let prepared: OperationResult | null = null;
  let target: { codeRelease: string; sourceRevision: string };
  let steps = (select: Step['state']): Step[] => [{ name: 'select', state: select }];
  if ('rev' in from) {
    work.steps([{ name: 'prepare', state: 'running' }, { name: 'select', state: 'pending' }]);
    const { engine, result } = await withSiteCheckout(work.runtime, work.settings, () =>
      prepare(work, branch, from.rev),
    );
    prepared = result;
    steps = (select) => [{ name: 'prepare', state: 'succeeded' }, { name: 'select', state: select }];
    if (engine.state !== 'done' || !engine.codeRelease || !engine.sourceRevision) {
      const failed: BranchResultCore = { ...EMPTY, branch, state: 'failed', code: result.code, message: result.message, prepared };
      return { outcome: { state: 'failed', result: failed, error: engineError(result.code ?? 'PUBLISH_FAILED', result.message ?? 'The code could not be prepared.'), steps: [{ name: 'prepare', state: 'failed' }, { name: 'select', state: 'skipped' }] } };
    }
    target = { codeRelease: engine.codeRelease, sourceRevision: engine.sourceRevision };
  } else {
    target = { codeRelease: from.code, sourceRevision: gitRevisionOf(from.sourceRevision ?? (await provenanceOf(work, from.code))) };
  }
  work.steps(steps('running'));
  const answer = await withBranches(work, (branches) => branches.select({ branch, ...target, requestedBy: work.principal, ...expectArgs(expect) }));
  const result = branchResult(work, answer, prepared);
  return { outcome: branchOutcome(result, steps(answer.state === 'done' || answer.state === 'noop' ? 'succeeded' : answer.state === 'failed' ? 'failed' : 'running')) };
};

class DeletionStopped extends Error {
  constructor(readonly boundary: 'cancelled' | 'claim-lost') {
    super(boundary === 'cancelled' ? 'cancelled before the branch was deleted' : 'lost its claim; nothing was started');
  }
}

// Under the branch manager's state lock, which recovery takes before it takes the claim of a
// deletion: the claim is checked, and the evidence linked, in one transaction before any store
// write. A worker that lost its claim, or was cancelled, deletes nothing.
export const branchRemoveHandler: Handler = (work) => withBranches(work, (branches) => removeWith(work, branches));

/** The deletion on an open branch manager (exported for tests with a memory store). */
export async function removeWith(work: WorkContext, branches: Pick<BranchManager, 'remove'>): Promise<{ outcome: Outcome }> {
  const { branch, expect } = branchRemoveInput.parse(work.input);
  try {
    const answer = await branches.remove({
      branch,
      requestedBy: work.principal,
      ...expectArgs(expect),
      begin: (db, evidence) => {
        const boundary = work.commitBoundary(db);
        if (boundary !== 'ok') throw new DeletionStopped(boundary);
        work.linkBranchDelete(db, JSON.stringify(evidence));
      },
      retain: unsettledDeletions,
    });
    return { outcome: branchOutcome(branchResult(work, answer, null)) };
  } catch (error) {
    if (error instanceof DeletionStopped && error.boundary === 'cancelled') return { outcome: { state: 'cancelled' } };
    throw error;
  }
}

export const branchBootstrapHandler: Handler = async (work) => {
  branchBootstrapInput.parse(work.input);
  const answer = await withBranches(work, (branches) => branches.bootstrap({ requestedBy: work.principal }));
  return { outcome: branchOutcome(branchResult(work, answer, null)) };
};
