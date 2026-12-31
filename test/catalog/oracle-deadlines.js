// The two answers a commit may give because its time was over although no read of it failed (docs/contracts/media-
// catalog.md §3.4), each held to the look at the clock that showed it (fault-store.js, `clock`): the machine may stand
// still at any moment, and then every read can be in time and the work still too late. A look excuses an answer only
// where the engine checks a deadline with it; the time it takes at the end of readiness is a measurement, and no check.
import { DEFAULT_BUDGETS } from '../../dist/catalog/journal/clock.js';
import {
  GENESIS_KEY,
  knowableFrom,
  looksAfter,
  lowestAsked,
  rootsRead,
  sawDeadlinePass,
  seen,
  workOn,
} from './oracle-history.js';

/**
 * Whether the commit reached the front of its queue only after its ordinary deadline: it began no work, sent nothing,
 * and its last look, the one at its turn, is a commit's ordinary time after its first, the one it was queued by.
 */
export function expiredAtItsTurn(oracle, outcome) {
  const { invocation, deliveredAt, error } = outcome;
  if (error?.code !== 'CATALOG_BUSY' || error.details.submitted !== false) return false;
  if (oracle.phases.some((phase) => phase.invocation === invocation)) return false;
  if (oracle.callsOf(invocation, deliveredAt).length > 0) return false;
  const { commitMs, reserveMs } = { ...DEFAULT_BUDGETS, ...outcome.budgets };
  const looks = looksAfter(oracle, outcome, outcome.startedAt ?? 0);
  return looks.length > 1 && looks.at(-1).ms >= looks[0].ms + commitMs - reserveMs;
}

/** Whether everything a replay from the opening of the root of `read` needs was delivered. */
function isWholeReplay(oracle, outcome, read) {
  const { root, call } = read;
  const sent = workOn(oracle, outcome.invocation, call, outcome.deliveredAt);
  return lowestAsked(sent, root) <= root.opening.seq && knowableFrom(oracle, outcome, read, root.tip.seq);
}

/**
 * Whether the commit stopped in readiness because its deadline had passed. While something its replay needs was not
 * delivered, any late look is the check before a read it then did not send; genesis is asked for last, so with it
 * asked for no entry was left to send. With everything delivered, only the checks of the replay itself are left; a root
 * found missing leaves nothing to replay.
 */
export function readinessRanOut(oracle, outcome) {
  const { invocation, deliveredAt } = outcome;
  const work = oracle.phases.filter((phase) => phase.invocation === invocation).at(-1);
  if (work?.name !== 'readiness') return false;
  const answered = oracle.seenBy(invocation, deliveredAt);
  if (answered.some((call) => call.outcome === 'missing')) return false;
  const read = rootsRead(oracle, invocation, deliveredAt).at(-1);
  if (read === undefined || !isWholeReplay(oracle, outcome, read)) {
    const askedLast = oracle.callsOf(invocation, deliveredAt).some((call) => call.key === GENESIS_KEY);
    return !askedLast && looksAfter(oracle, outcome, work.at).some((look) => look.ms >= work.endsAtMs);
  }
  const reads = workOn(oracle, invocation, read.call, deliveredAt).filter((call) => seen(call, deliveredAt));
  return sawDeadlinePass(oracle, outcome, work, reads, read.root.tip.seq);
}
