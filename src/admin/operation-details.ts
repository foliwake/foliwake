// `/api/sites/:id/operation-details`: what the owner sees and decides about the long lists of old operations, under
// History › Activity. Only for accounts with authority over the installation; the router checks that before.
//
//   GET  …            what is stored of the site, and the decision that runs or ran last: cheap, read with the screen
//   POST …/numbers    every operation read anew, for the dialog; `seen` names what was shown. It changes nothing, but
//                     it starts a process, so it has the guards of a decision (CSRF header, origin)
//   POST …/decision   { choice, seen, scannedAt }: approves what was shown, or refuses when anything changed
//
// Both POSTs take their turn (site-turns.ts). A second reading of a site gets the answer of the first; while a decision
// runs, nothing else begins at its site. The answer to a decision comes once the approval is written. The removal goes
// on after it, and the first address says so.
import type { Site } from '../sites/config.js';
import type { Decision, ShownSite } from '../operations/detail-removal/decide.js';
import { type DecisionParent, type Task, doInChild } from '../operations/detail-removal/look-in-child.js';
import { detailsView } from '../operations/detail-removal/owner-view.js';
import type { AdminSession } from './account-session.js';
import { type DecisionRecord, RunningDecision } from './details-decision.js';
import { blockedBy, decisionRuns, noAnswer, siteGone } from './details-refusals.js';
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

function decisionIn(body: unknown, by: string): Decision {
  const { choice, seen, scannedAt } = (body ?? {}) as Record<string, unknown>;
  const isChoice = choice === 'remove' || choice === 'keep';
  if (!isChoice || typeof seen !== 'string' || typeof scannedAt !== 'string') {
    throw new ApiError(400, 'BAD_REQUEST', 'A decision needs "choice" (remove or keep), "seen" and "scannedAt".');
  }
  return { choice, seen, scannedAt, by };
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class OperationDetails {
  readonly #stopping = new AbortController();
  readonly #turns = new SiteTurns(PROCESSES_AT_ONCE);
  readonly #readings = new Map<string, Promise<ShownSite>>();
  /** The last one of each site, also when it has ended. */
  readonly #decisions = new Map<string, RunningDecision>();

  constructor(private readonly options: DetailsOptions) {}

  async api({ method, rest, site, session }: DetailsRequest, body: unknown): Promise<[number, unknown]> {
    const route = `${method} ${rest}`;
    if (route === 'GET ') return [200, { ...(await detailsView(site)), decision: this.#told(site.id) }];
    if (route === 'POST /numbers') return [200, await this.#numbers(site.id)];
    if (route === 'POST /decision') {
      return [200, await this.#decide(site.id, session.id, decisionIn(body, session.grant.principal))];
    }
    throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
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

  async #decide(site: string, session: string, decision: Decision): Promise<{ approved: true }> {
    if (this.#isDeciding(site)) throw decisionRuns();
    const running = new RunningDecision({
      decision,
      isAllowed: () => this.options.isOwner(session),
      carryOut: (parent) => this.#do(site, { kind: 'decide', decision }, parent),
      stopping: this.#stopping.signal,
      onFailure: (error) => {
        console.error(`[operations] site ${site}: the decision about old operations failed: ${reasonOf(error)}`);
      },
    });
    this.#decisions.set(site, running);
    await running.approved;
    return { approved: true };
  }
}
