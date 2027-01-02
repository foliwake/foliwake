// Withdrawing versions of a lookup (docs/contracts/releases-delivery.md §3.10): an ordinary site release whose history
// has them under `withdrawn`. Live answers 410 for them from its commit on, and nothing publishes them again until the
// withdrawal is undone. No page and no stored file changes.
import {
  isWithdrawn,
  type LookupHistory,
  wasLive,
  withoutWithdrawn,
  withWithdrawn,
} from '@foliwake/release-formats/lookup-history';
import { isLookupVersionId, type LookupVersionId } from '@foliwake/release-formats/lookups';

import { ownValue } from '../shared/own-value.js';
import { noteLookup, STILL } from './current-lookups.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LookupWithdrawal } from './intent-parts.js';
import type { LiveState } from './live-state.js';
import { readHistory, storeHistory } from './lookup-objects.js';
import { choiceOf } from './lookup-moves.js';
import type { ReleaseLookups } from './lookup-steps.js';
import type { PublisherCore } from './publisher-core.js';
import type { WithdrawRequest } from './publisher-requests.js';
import type { PublishResult } from './publisher-types.js';
import type { SiteReleaseLookup } from './records.js';
import { refuseOtherLive } from './request-checks.js';
import type { PublisherSteps } from './step-types.js';

const badRequest = (why: string) => new PublishError('PUBLISH_BAD_REQUEST', `${why}. ${STILL}`);

/** The live entry of a lookup that has versions, or a refusal. */
export function pastLookup({ lookups = {} }: ReleaseLookups, collection: string) {
  const entry = ownValue(lookups, collection);
  if (entry?.history !== undefined) return entry;
  throw badRequest(`No version of a lookup of collection "${collection}" was ever live`);
}

/** Of the named versions, those that a withdrawal (or its undoing) changes. One that was never live is refused. */
export function versionsToChange(
  history: LookupHistory,
  versions: readonly LookupVersionId[],
  undo: boolean,
): LookupVersionId[] {
  const unknown = versions.find((version) => !wasLive(history, version));
  if (unknown !== undefined) {
    throw badRequest(`The version ${unknown} of the lookup "${history.collection}" was never live`);
  }
  return versions.filter((version) => isWithdrawn(history, version) === undo);
}

function checkedWithdrawal({ collection, versions, undo = false }: WithdrawRequest): LookupWithdrawal {
  if (typeof collection !== 'string' || collection === '') throw badRequest('`collection` must name a collection');
  const isList = Array.isArray(versions) && versions.length > 0 && versions.every(isLookupVersionId);
  if (!isList) throw badRequest('`versions` must be versions of the lookup (cp_<64 hex>), at least one');
  return { collection, versions: [...new Set(versions as LookupVersionId[])], undo: undo === true };
}

/**
 * Live's own entry after a withdrawal or its undoing, as the release of the operation has it. A current version that
 * was withdrawn is current no more.
 */
export async function withdrawnEntry(
  { store, ts }: PublisherCore,
  intent: PublishIntent,
  name: string,
  was: SiteReleaseLookup,
): Promise<SiteReleaseLookup> {
  const { versions, undo } = required(intent.withdrawal, 'withdrawal', intent);
  const before = await readHistory(store, name, was);
  const after = undo ? withoutWithdrawn(before, versions) : withWithdrawn(before, versions, ts());
  const choice = choiceOf(was);
  const isStillCurrent = choice !== null && !isWithdrawn(after, choice.version);
  if (!isStillCurrent) noteLookup(intent, `The lookup "${name}" has no current version until its next publication.`);
  return { target: was.target, ...(isStillCurrent ? choice : {}), history: await storeHistory(store, after) };
}

export type WithdrawSteps = Pick<PublisherSteps, 'newIntent' | 'progress' | 'guarded' | 'terminal' | 'requireLive'> &
  Pick<PublisherSteps, 'setBase' | 'commitLoop'> & {
    buildTarget: (intent: PublishIntent, live: LiveState) => Promise<void>;
  };

/** `withdraw`: versions of a lookup that are answered no more, or with `undo` again. */
export function withdrawOp({ store }: PublisherCore, steps: WithdrawSteps) {
  const { newIntent, progress, guarded, terminal, requireLive, setBase, buildTarget, commitLoop } = steps;

  async function withdraw(request: WithdrawRequest = {}): Promise<PublishResult> {
    const intent = newIntent('collection_withdraw', { requestedBy: request.requestedBy, pages: [] });
    progress(intent, 'validating');
    return guarded(intent, async () => {
      const asked = checkedWithdrawal(request);
      const { collection, undo } = asked;
      if (!request.expectLive) throw badRequest('`expectLive` must be the live release the versions were chosen on');
      const live = await requireLive();
      refuseOtherLive(intent, request.expectLive, live);
      setBase(intent, live);
      const history = await readHistory(store, collection, pastLookup(live.sr, collection));
      const versions = versionsToChange(history, asked.versions, undo);
      if (versions.length === 0) {
        const already = undo ? 'No named version is withdrawn' : 'Every named version is withdrawn already';
        return terminal(intent, 'noop', null, `${already}.`);
      }
      intent.collections = [collection];
      intent.withdrawal = { collection, versions, undo };
      await buildTarget(intent, live);
      return commitLoop(intent);
    });
  }

  return { withdraw };
}
