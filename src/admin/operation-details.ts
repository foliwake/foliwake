// `/api/sites/:id/operation-details`: what the owner sees and decides about the long lists of old operations, under
// History › Activity. Only for accounts with authority over the installation; the router checks that before.
//
//   GET  …            what is stored of the site, and the decision that runs or ran last: cheap, read with the screen
//   GET  …/decisions/<id>  one decision by the ID of its submission: how it ended, or null when nothing is known of it
//   POST …/numbers    every operation read anew, for the dialog; `seen` names what was shown, `basis` what "keep" rests
//                     on. No operation and no approval changes. But it starts a process, and turns on the write-ahead
//                     log of a restored database, so it has the guards of a decision (CSRF header, origin)
//   POST …/decision   { id, choice, seen, basis, scannedAt }: approves the choice, or refuses when what it rests on
//                     changed. The same submission, sent again, has the same answer and does nothing again
//
// Both POSTs take their turn (site-turns.ts). A second reading of a site gets the answer of the first; while a decision
// runs, nothing else begins at its site. The answer to a decision comes once the approval is written. The removal goes
// on after it, and the first address says so.
import type { Site } from '../sites/config.js';
import type { Decision, ShownSite } from '../operations/detail-removal/decide.js';
import { type DecisionParent, type Task, doInChild } from '../operations/detail-removal/look-in-child.js';
import { unreadable } from '../operations/detail-removal/folder.js';
import { detailsView, storedDecision } from '../operations/detail-removal/owner-view.js';
import type { StoredDecision } from '../operations/detail-removal/records.js';
import type { AdminSession } from './account-session.js';
import { type DecisionRecord, RunningDecision } from './details-decision.js';
import { blockedBy, decisionRuns, noAnswer, otherSubmission, siteGone } from './details-refusals.js';
import { ApiError } from './errors.js';
import { SiteTurns } from './site-turns.js';

/** Each reads a whole history, which takes a processor and memory for seconds. */
const PROCESSES_AT_ONCE = 2;

export interface DetailsRequest {
  method: string;
  /** What follows `/operation-details`. */
  rest: string;
  site: Site;
  /** The session of the signed-in account. */
  session: Pick<AdminSession, 'id' | 'grant'>;
}

export interface DetailsOptions {
  configFile: string;
  /** Whether a session still has authority over the installation, looked up now. */
  isOwner: (session: string) => Promise<boolean>;
  run?: typeof doInChild;
}

/** How many decisions of a site the server remembers; the approved ones are in the site's database for good. */
const REMEMBERED = 20;
const SUBMISSION_ID = /^[0-9a-f]{32}$/;

function decisionIn(body: unknown, by: string): Decision {
  const { id, choice, seen, basis, scannedAt } = (body ?? {}) as Record<string, unknown>;
  const isChoice = choice === 'remove' || choice === 'keep';
  const isShown = typeof seen === 'string' && typeof basis === 'string' && typeof scannedAt === 'string';
  if (!isChoice || !isShown) {
    const message = 'A decision needs "choice" (remove or keep), "seen", "basis" and "scannedAt".';
    throw new ApiError(400, 'BAD_REQUEST', message);
  }
  if (typeof id !== 'string' || !SUBMISSION_ID.test(id)) {
    throw new ApiError(400, 'BAD_REQUEST', 'A decision needs an "id" of 32 hexadecimal digits.');
  }
  return { id, choice, seen, basis, scannedAt, by };
}

const recordOf = ({ id, choice, at }: StoredDecision): DecisionRecord => {
  return { id, choice, since: at, step: 'ended', end: { at, isApproved: true, text: null } };
};

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Without the database it cannot be told whether the submission was carried out before, so it is not begun. */
function storedOrRefused(site: Site, id: string): StoredDecision | null {
  try {
    return storedDecision(site, id);
  } catch (error) {
    throw blockedBy(unreadable(`the state database cannot be read (${reasonOf(error)})`));
  }
}

export class OperationDetails {
  readonly #stopping = new AbortController();
  readonly #turns = new SiteTurns(PROCESSES_AT_ONCE);
  readonly #readings = new Map<string, Promise<ShownSite>>();
  /** The last ones of each site, the newest at the end, also those that have ended. */
  readonly #decisions = new Map<string, RunningDecision[]>();

  constructor(private readonly options: DetailsOptions) {}

  async api({ method, rest, site, session }: DetailsRequest, body: unknown): Promise<[number, unknown]> {
    const route = `${method} ${rest}`;
    if (route === 'GET ') return [200, { ...(await detailsView(site)), decision: this.#told(site.id) }];
    if (route === 'POST /numbers') return [200, await this.#numbers(site.id)];
    if (route === 'POST /decision') {
      return [200, await this.#decide(site, session.id, decisionIn(body, session.grant.principal))];
    }
    const [, id] = /^GET \/decisions\/(\w+)$/.exec(route) ?? [];
    if (id !== undefined) return [200, { decision: this.#outcomeOf(site, id) }];
    throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
  }

  /** Ends a removal after its batch, and a reading; none starts afterwards. */
  async stop(): Promise<void> {
    this.#stopping.abort();
    const decisions = [...this.#decisions.values()].flat().map(({ ended }) => ended);
    await Promise.allSettled([...decisions, ...this.#readings.values()]);
  }

  #told(site: string): DecisionRecord | null {
    const last = this.#decisions.get(site)?.at(-1);
    return last?.isTold() ? last.record : null;
  }

  #isDeciding(site: string): boolean {
    return this.#decisions.get(site)?.at(-1)?.isRunning === true;
  }

  #known(site: string, id: string): RunningDecision | undefined {
    return this.#decisions.get(site)?.find(({ record }) => record.id === id);
  }

  /** What the database has is the outcome, also after a restart; what is not there was not approved. */
  #outcomeOf(site: Site, id: string): DecisionRecord | null {
    const known = this.#known(site.id, id)?.record ?? null;
    if (known !== null && known.end?.isApproved !== null) return known;
    const stored = storedDecision(site, id);
    return stored === null ? known : recordOf(stored);
  }

  #do<T extends Task>(site: string, task: T, parent?: DecisionParent) {
    const { configFile, run = doInChild } = this.options;
    return this.#turns.run(site, async () => run({ configFile, site, task }, this.#stopping.signal, parent));
  }

  async #read(site: string): Promise<ShownSite> {
    const shown = await this.#do(site, { kind: 'show' });
    if (shown === null) throw this.#stopping.signal.aborted ? noAnswer(false, true) : siteGone();
    if ('obstacle' in shown) throw blockedBy(shown.obstacle);
    return shown;
  }

  async #numbers(site: string): Promise<ShownSite> {
    if (this.#isDeciding(site)) throw decisionRuns();
    const running = this.#readings.get(site);
    if (running !== undefined) return running;
    const reading = this.#read(site).finally(() => this.#readings.delete(site));
    this.#readings.set(site, reading);
    return reading;
  }

  /** Whether the submission was approved before this server was started; throws when its ID is of another one. */
  #isStored(site: Site, { id, choice, by }: Decision): boolean {
    const stored = storedOrRefused(site, id);
    if (stored === null) return false;
    if (stored.choice !== choice || stored.by !== by) throw otherSubmission();
    return true;
  }

  /** Nothing is waited for until the decision is known here: the same submission twice at once is one. */
  async #decide(site: Site, session: string, decision: Decision): Promise<{ approved: true }> {
    const known = this.#known(site.id, decision.id);
    if (known?.isSame(decision) === false) throw otherSubmission();
    if (known !== undefined || !this.#isStored(site, decision)) {
      await (known ?? this.#begin(site, session, decision)).approved;
    }
    return { approved: true };
  }

  #begin(site: Site, session: string, decision: Decision): RunningDecision {
    if (this.#isDeciding(site.id)) throw decisionRuns();
    const running = new RunningDecision({
      decision,
      isAllowed: () => this.options.isOwner(session),
      carryOut: (parent) => this.#do(site.id, { kind: 'decide', decision }, parent),
      isStored: () => storedDecision(site, decision.id) !== null,
      stopping: this.#stopping.signal,
      onFailure: (error) => {
        console.error(`[operations] site ${site.id}: the decision about old operations failed: ${reasonOf(error)}`);
      },
    });
    const before = this.#decisions.get(site.id) ?? [];
    this.#decisions.set(site.id, [...before, running].slice(-REMEMBERED));
    return running;
  }
}
