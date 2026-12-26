// Readable host names of branches, moved from index.ts: `feature-hero` → feature-hero.<previewBaseHost>. The first
// claimant wins (create-only); a released name or one held by a deleted branch is claimed by CAS. A host problem
// never fails the branch operation: it is reported as `hostNote`.
import type { OperationId } from '../publish/records.js';
import { storeFailure } from '../publish/told-failure.js';
import { canonicalBytes } from '../shared/canonical.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import {
  type BranchHostRecord,
  type BranchLabel,
  branchHostKey,
  branchLabel,
  branchNameProblem,
  readBranchRef,
  readableHostName,
} from '@foliwake/release-formats/branches';
import { JSON_TYPE } from './branch-cas.js';
import { newOperationId } from './branch-intent.js';
import type { BranchOutcome, BranchResult } from './index.js';

/** What the host steps read from the branch manager. */
export interface HostCore {
  store: Store;
  ts: () => string;
}

export function branchHostSteps(core: HostCore) {
  const { readHostRecord, ownedHost, ownerGone } = hostRecordSteps(core);
  const { withHost } = claimHostSteps({ ...core, readHostRecord, ownerGone });
  return { readHostRecord, ownedHost, withHost };
}

// The host record of a name, the host a branch owns, and whether an owner is gone.
function hostRecordSteps(core: Pick<HostCore, 'store'>) {
  const { store } = core;

  async function readHostRecord(name: string): Promise<{ record: BranchHostRecord; token: string } | null> {
    const key = branchHostKey(name);
    const result = await store.get(key);
    if (result.status !== 'ok') return null;
    let record: unknown;
    try {
      record = JSON.parse(result.body.toString('utf8'));
    } catch {
      throw new StoreError('integrity', `${key} is not valid JSON`);
    }
    // Written only by claimHost/releaseHost below (from a record they built).
    return { record: record as BranchHostRecord, token: result.token };
  }

  // The readable host name `branch` owns, or null.
  async function ownedHost(branch: string): Promise<string | null> {
    const name = readableHostName(branch);
    if (!name) return null;
    const found = await readHostRecord(name);
    return found && found.record.state === 'active' && found.record.branch === branch ? name : null;
  }

  // Can a readable host owned by `other` be taken over? Only when that branch
  // no longer exists or was deleted (a deletion that could not release it).
  async function ownerGone(other: string): Promise<boolean> {
    if (branchNameProblem(other) !== null) return true;
    const found = await readBranchRef(store, branchLabel(other));
    return !found || found.ref.branch !== other || Boolean(found.ref.retired);
  }

  return { readHostRecord, ownedHost, ownerGone };
}

type HostRecordSteps = ReturnType<typeof hostRecordSteps>;

function claimHostSteps(core: HostCore & Pick<HostRecordSteps, 'readHostRecord' | 'ownerGone'>) {
  const { store, ts, readHostRecord, ownerGone } = core;

  // First claimant wins (create-only); a released name is claimed by CAS. Never
  // fails the branch operation: a problem is reported as `hostNote`.
  // `generation` is the branch-ref generation the operation committed or found:
  // a record this branch holds for an older incarnation is renewed by CAS, which changes its token, so a delayed
  // release by that deletion fails.
  async function claimHost(
    branch: string,
    label: BranchLabel,
    operation: OperationId,
    generation: number,
  ): Promise<{ host: string | null; hostNote?: string }> {
    const name = readableHostName(branch);
    if (!name) return { host: null, hostNote: `The readable host name of ${branch} is reserved; use its label host.` };
    const record = (): Buffer =>
      canonicalBytes({
        schema: 'branch-host/1',
        host: name,
        branch,
        label,
        state: 'active',
        generation,
        operation,
        at: ts(),
      } satisfies BranchHostRecord);
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const found = await readHostRecord(name);
        if (!found) {
          if ((await store.putCreateOnly(branchHostKey(name), record(), JSON_TYPE)).status === 'created')
            return { host: name };
          continue;
        }
        if (found.record.state === 'active' && found.record.branch === branch) {
          // Held for this incarnation, or already renewed by a newer one.
          if (found.record.generation >= generation) return { host: name };
        } else if (found.record.state === 'active' && !(await ownerGone(found.record.branch))) {
          return {
            host: null,
            hostNote: `The readable host name ${name} belongs to branch ${JSON.stringify(found.record.branch)}; ${branch} is served on its label host only.`,
          };
        }
        if ((await store.putIfMatch(branchHostKey(name), record(), found.token, JSON_TYPE)).status === 'ok')
          return { host: name };
      }
      return {
        host: null,
        hostNote: `The readable host name ${name} changed concurrently; re-run the update to claim it.`,
      };
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      return {
        host: null,
        hostNote: `The readable host name ${name} could not be claimed. ${storeFailure(error)} Re-run the update.`,
      };
    }
  }

  async function withHost(result: BranchResult): Promise<BranchResult> {
    if (result.state !== 'done' && result.state !== 'noop') return result;
    const done = result as BranchOutcome;
    // done/noop always carry the committed generation (current()).
    return {
      ...done,
      ...(await claimHost(done.branch, done.label, done.operationId ?? newOperationId(), done.generation ?? 0)),
    };
  }

  return { claimHost, withHost };
}
