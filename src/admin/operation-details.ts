// `/api/sites/:id/operation-details`: what the owner sees and decides about the long lists of old operations, under
// History › Activity. Only for accounts with authority over the installation. That is checked here, for a decision only
// after its ID is used up; the router has checked the session, and for a POST the CSRF header and the origin.
//
//   GET  …            what is stored of the site, and the decision that runs or ran last: cheap, read with the screen
//   GET  …/decisions/<id>/<choice>  what became of a submission, for the account that made it; null: not known
//   POST …/numbers    every operation read anew, for the dialog, with an `id` that is good for one decision
//                     (details-tickets.ts). No operation and no approval changes. But it starts a process, and turns on
//                     the write-ahead log of a restored database, so it has the guards of a decision (CSRF, origin)
//   POST …/decision   { id, choice }: approves the choice, or refuses when what was shown under the ID changed. An ID
//                     that was used, or that this process did not make, begins nothing: the answer is what is known
//
// Both POSTs take their turn (site-turns.ts). A second reading of a site gets the answer of the first; while a decision
// runs, nothing else begins at its site. The answer to a decision comes once the approval is written. The removal goes
// on after it, and the first address says so.
import type { Site } from '../sites/config.js';
import type { ShownSite } from '../operations/detail-removal/decide.js';
import { type DecisionParent, type Task, doInChild } from '../operations/detail-removal/look-in-child.js';
import { detailsView, storedDecision } from '../operations/detail-removal/owner-view.js';
import type { StoredDecision } from '../operations/detail-removal/records.js';
import type { AdminSession } from './account-session.js';
import { Attempt } from './details-attempt.js';
import { type DecisionRecord, RunningDecision } from './details-decision.js';
import { blockedBy, decisionRuns, noAnswer, numbersOld, siteGone, unknownOutcome } from './details-refusals.js';
import { type Submitted, type Ticket, Tickets, type Use, isValid } from './details-tickets.js';
import { ApiError } from './errors.js';
import { requireInstallation } from './installation.js';
import { SiteTurns } from './site-turns.js';

/** Each reads a whole history, which takes a processor and memory for seconds. */
const PROCESSES_AT_ONCE = 2;

export interface DetailsRequest {
  method: string;
  /** What follows `/operation-details`. */
  rest: string;
  /** The ID of the site. */
  site: string;
  /** The session of the signed-in account. */
  session: Pick<AdminSession, 'id' | 'grant'>;
}

export interface DetailsOptions {
  configFile: string;
  /** The site as it is configured now; throws the refusal when there is none, or it cannot be resolved. */
  siteOf: (id: string) => Promise<Site>;
  /** Whether a session still has authority over the installation, looked up now. */
  isOwner: (session: string) => Promise<boolean>;
  run?: typeof doInChild;
}

function submittedIn(body: unknown, by: string): Submitted {
  const { id, choice } = (body ?? {}) as Record<string, unknown>;
  if ((choice !== 'remove' && choice !== 'keep') || typeof id !== 'string') {
    throw new ApiError(400, 'BAD_REQUEST', 'A decision needs "choice" (remove or keep) and the "id" of the numbers.');
  }
  return { id, choice, by };
}

const recordOf = ({ choice, at }: StoredDecision): DecisionRecord => {
  return { choice, since: at, step: 'ended', end: { at, isApproved: true, text: null } };
};

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class OperationDetails {
  readonly #stopping = new AbortController();
  readonly #turns = new SiteTurns(PROCESSES_AT_ONCE);
  readonly #readings = new Map<string, Promise<ShownSite>>();
  readonly #tickets = new Tickets();
  /** The last one of each site, also when it has ended. */
  readonly #decisions = new Map<string, RunningDecision>();

  constructor(private readonly options: DetailsOptions) {}

  async api(request: DetailsRequest, body: unknown): Promise<[number, unknown]> {
    const { method, rest, session } = request;
    const route = `${method} ${rest}`;
    const by = session.grant.principal;
    if (route === 'POST /decision') return [200, await this.#decide(request, submittedIn(body, by))];
    const site = await this.#allowedSite(request);
    if (route === 'GET ') return [200, { ...(await detailsView(site)), decision: this.#told(site.id) }];
    if (route === 'POST /numbers') return [200, await this.#numbers(site, by)];
    const [, id, choice] = /^GET \/decisions\/(\w+)\/(\w+)$/.exec(route) ?? [];
    if (id !== undefined) return [200, { decision: this.#outcomeOf(site, submittedIn({ id, choice }, by)) }];
    throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
  }

  #allowedSite({ site, session }: DetailsRequest): Promise<Site> {
    requireInstallation(session.grant);
    return this.options.siteOf(site);
  }

  /** Ends a removal after its batch, and a reading; none starts afterwards. */
  async stop(): Promise<void> {
    this.#stopping.abort();
    const decisions = [...this.#decisions.values()].map(({ ended }) => ended);
    await Promise.allSettled([...decisions, ...this.#readings.values()]);
  }

  #told(site: string): DecisionRecord | null {
    const last = this.#decisions.get(site);
    return last?.isTold() ? last.record : null;
  }

  #isDeciding(site: string): boolean {
    return this.#decisions.get(site)?.isRunning === true;
  }

  /**
   * What is known of a submission: an approval in the database first, looked up each time, then what this process saw.
   * Null: nothing, or not for this account and choice.
   */
  #outcomeOf(site: Site, submitted: Submitted): DecisionRecord | null {
    const seen = this.#useOf(site, submitted)?.record ?? null;
    try {
      const stored = storedDecision(site, submitted.id);
      if (stored === null) return seen;
      return stored.choice === submitted.choice && stored.by === submitted.by ? recordOf(stored) : null;
    } catch {
      return seen?.end?.isApproved === false ? null : seen; // a refusal is not told without the database
    }
  }

  #useOf(site: Site, submitted: Submitted): Use | null {
    const use = this.#tickets.of(site.id, submitted)?.use ?? null;
    return use?.record.choice === submitted.choice ? use : null;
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

  /** Whoever asks at the same time shares the reading, and gets an ID of their own. */
  async #numbers(site: Site, by: string) {
    const shown = await this.#reading(site.id);
    const { report, isOwnDatabase, basis } = shown;
    return { id: this.#tickets.issue(site, by, shown), report, isOwnDatabase, basis };
  }

  async #reading(site: string): Promise<ShownSite> {
    if (this.#isDeciding(site)) throw decisionRuns();
    const running = this.#readings.get(site);
    if (running !== undefined) return running;
    const reading = this.#read(site).finally(() => this.#readings.delete(site));
    this.#readings.set(site, reading);
    return reading;
  }

  /** The ticket is used up before anything is looked up: whatever is refused then stays refused. */
  async #decide(request: DetailsRequest, submitted: Submitted): Promise<{ approved: true }> {
    const ticket = this.#tickets.of(request.site, submitted);
    if (ticket !== undefined && ticket.use === null) {
      const begin = () => this.#begin(request, submitted, ticket);
      ticket.use = new Attempt(submitted.choice, begin, (error) => this.#logFailure(request.site, error));
      await ticket.use.approved;
    } else await this.#answerAgain(await this.#allowedSite(request), submitted);
    return { approved: true };
  }

  /** The outcome as the first answer had it; nothing is begun. */
  async #answerAgain(site: Site, submitted: Submitted): Promise<void> {
    const known = this.#outcomeOf(site, submitted);
    if (known?.end?.isApproved === true) return;
    const use = known === null ? null : this.#useOf(site, submitted);
    if (use === null) throw unknownOutcome();
    await use.approved;
  }

  /** Throws why nothing is begun. */
  async #begin(request: DetailsRequest, { id, choice, by }: Submitted, ticket: Ticket): Promise<RunningDecision> {
    const site = await this.#allowedSite(request);
    if (!isValid(ticket, site)) throw numbersOld();
    if (this.#isDeciding(site.id)) throw decisionRuns();
    const decision = { id, choice, by, ...ticket.shown };
    const running = new RunningDecision({
      decision,
      isAllowed: () => this.options.isOwner(request.session.id),
      carryOut: (parent) => this.#do(site.id, { kind: 'decide', decision }, parent),
      isStored: () => storedDecision(site, id) !== null,
      stopping: this.#stopping.signal,
      onFailure: (error) => this.#logFailure(site.id, error),
    });
    this.#decisions.set(site.id, running);
    return running;
  }

  #logFailure(site: string, error: unknown): void {
    console.error(`[operations] site ${site}: the decision about old operations failed: ${reasonOf(error)}`);
  }
}

const ADDRESS = /^\/api\/sites\/([^/]+)\/operation-details(\/.*)?$/;

/** The request when it is for these addresses, else null. */
export function detailsRequest(
  method: string,
  pathname: string,
  session: DetailsRequest['session'],
): DetailsRequest | null {
  const [, site, rest = ''] = ADDRESS.exec(pathname) ?? [];
  if (site === undefined) return null;
  try {
    return { method, rest, site: decodeURIComponent(site), session };
  } catch {
    throw new ApiError(400, 'BAD_REQUEST', 'Malformed site ID.');
  }
}
