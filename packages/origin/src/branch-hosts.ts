// Which branch a request's host selects, and the answers for a host that names none.
import { propertyOf } from '@foliwake/versioned-repository/foliwake-records';
import {
  type BranchLabel,
  type BranchRefRecord,
  branchRefKey,
  isReadableHostName,
} from '@foliwake/release-formats/branches';
import { branchExists, forgetBranch, readableHostLabel } from './eligibility.js';
import type { HandlerState } from './handler-state.js';
import type { BranchHost } from './hosts.js';
import { readMutable } from './release-reads.js';
import { DIAGNOSTIC_HEADERS, type Exchange, diagnosticsPage, send } from './responses.js';

export const NO_BRANCH_HOST: BranchHost = Object.freeze({ explicit: false });

export type ExplicitBranchHost = Extract<BranchHost, { explicit: true }>;

/** The branch selection of one request. */
export interface RequestBranch {
  host: BranchHost;
  label: BranchLabel;
  /** Readable host name, when the request used one. */
  hostName: string | null;
}

export function unknownBranch(state: HandlerState, exchange: Exchange, host: ExplicitBranchHost): void {
  const name = host.label ?? host.raw;
  const isReadableName = !host.label && isReadableHostName(host.raw);
  const nameKind = isReadableName ? 'host name' : 'label';
  const advice = host.label || isReadableName
    ? 'Select code for the branch first (foliwake branch update <branch>) and use the preview URL that ' +
      'foliwake branch list prints.'
    : 'This is not a valid branch label.';
  const headers = { ...DIAGNOSTIC_HEADERS, 'X-Preview-Branch-Label': host.label ?? 'invalid' };
  const page = diagnosticsPage('Unknown branch preview', [
    `No branch preview exists for the ${nameKind} "${name}".`,
    advice,
    'The default branch is not served in its place.',
  ]);
  send(state, exchange, 404, headers, page);
}

/** The request's branch; null when the host names no branch, which has then been answered. */
export async function resolveRequestBranch(
  state: HandlerState,
  exchange: Exchange,
  host: BranchHost,
): Promise<RequestBranch | null> {
  if (!host.explicit) return { host, label: state.defaultLabel, hostName: null };
  if (host.label) return { host, label: host.label, hostName: null };
  if (isReadableHostName(host.raw)) {
    const owner = await readableHostLabel(state, host.raw);
    if (owner) return { host, label: owner, hostName: host.raw };
  }
  unknownBranch(state, exchange, host);
  return null;
}

// Assets on an explicit branch host need an existing branch (pages check
// it with their single read of the branch ref).
export async function answeredUnknownBranchOfAsset(
  state: HandlerState,
  exchange: Exchange,
  { host, label }: RequestBranch,
): Promise<boolean> {
  if (!host.explicit || (await branchExists(state, label))) return false;
  unknownBranch(state, exchange, host);
  return true;
}

/**
 * A fresh read of the branch reference; a retired or missing one drops the label's evidence and
 * gives null.
 */
export async function readActiveBranchRef(state: HandlerState, label: BranchLabel): Promise<unknown> {
  const branchRef = await readMutable(state, branchRefKey(label));
  if (branchRef && propertyOf(branchRef, 'retired') == null) return branchRef;
  forgetBranch(state, label);
  return null;
}

/** What names the branch on every branch-host response. */
export function branchIdentityHeaders(
  branchRef: BranchRefRecord,
  label: BranchLabel,
  hostName: string | null,
): Record<string, string> {
  return {
    'X-Preview-Branch': branchRef.branch,
    'X-Branch-Generation': String(branchRef.generation),
    'X-Preview-Branch-Label': label,
    ...(hostName ? { 'X-Preview-Branch-Host': hostName } : {}),
  };
}
