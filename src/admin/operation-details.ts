// `/api/sites/:id/operation-details`: what the owner sees and decides about the long lists of old operations, under
// History › Activity. Only for accounts with authority over the installation; the router checks that before.
//
//   GET  …            what is stored of the site: cheap, read with the screen (detail-removal/owner-view.ts)
//   GET  …/numbers    every operation read anew, for the dialog; `seen` names what was shown
//   POST …/decision   { choice, seen, scannedAt }: approves what was shown, or refuses when anything changed
//
// The answer to a decision comes once the approval is written. The removal goes on after it, and the first address
// says so.
import type { Site } from '../sites/config.js';
import type { Decision, DecisionResult } from '../operations/detail-removal/decide.js';
import { type Task, doInChild } from '../operations/detail-removal/look-in-child.js';
import type { Blocker } from '../operations/detail-removal/rule.js';
import { detailsView } from '../operations/detail-removal/owner-view.js';
import { ApiError } from './errors.js';

export interface DetailsRequest {
  method: string;
  /** What follows `/operation-details`. */
  rest: string;
  site: Site;
  /** The signed-in account. */
  principal: string;
}

const changed = (): ApiError =>
  new ApiError(409, 'OPERATION_DETAILS_CHANGED', 'Something changed since these numbers were shown. Nothing was done.');

function blockedBy(blocker: Blocker | null): ApiError {
  const { operation, detail } = blocker ?? { operation: null, detail: 'something is unfinished' };
  const what = operation === null ? detail : `operation ${operation}: ${detail}`;
  return new ApiError(409, 'OPERATION_DETAILS_BLOCKED', `Nothing can be done now: ${what}.`);
}

function decisionIn(body: unknown, by: string): Decision {
  const { choice, seen, scannedAt } = (body ?? {}) as Record<string, unknown>;
  const isChoice = choice === 'remove' || choice === 'keep';
  if (!isChoice || typeof seen !== 'string' || typeof scannedAt !== 'string') {
    throw new ApiError(400, 'BAD_REQUEST', 'A decision needs "choice" (remove or keep), "seen" and "scannedAt".');
  }
  return { choice, seen, scannedAt, by };
}

/** Why nothing was approved; null: it was. */
function refusalOf(result: DecisionResult | null): ApiError | null {
  if (result === null) return new ApiError(409, 'OPERATION_DETAILS_STOPPED', 'The server stops. Nothing was done.');
  if (result.state === 'changed') return changed();
  if (result.state === 'blocked') return blockedBy(result.blocker);
  const { approved, ended, reason } = result.cleaning;
  if (approved !== null) return null;
  if (ended === 'setting-changed' || ended === 'approval-changed') return changed();
  return new ApiError(409, 'OPERATION_DETAILS_REFUSED', `Nothing was done: ${reason ?? ended}.`);
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class OperationDetails {
  readonly #stopping = new AbortController();
  readonly #deciding = new Map<string, { choice: Decision['choice']; end: Promise<void> }>();

  constructor(
    private readonly configFile: string,
    private readonly run: typeof doInChild = doInChild,
  ) {}

  async api({ method, rest, site, principal }: DetailsRequest, body: unknown): Promise<[number, unknown]> {
    const route = `${method} ${rest}`;
    if (route === 'GET ') return [200, { ...(await detailsView(site)), isRemoving: this.#isRemoving(site.id) }];
    if (route === 'GET /numbers') return [200, await this.#numbers(site.id)];
    if (route === 'POST /decision') return [200, await this.#decide(site.id, decisionIn(body, principal))];
    throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
  }

  /** Ends a removal after its batch; none starts afterwards. */
  async stop(): Promise<void> {
    this.#stopping.abort();
    await Promise.all([...this.#deciding.values()].map(({ end }) => end));
  }

  #isRemoving(site: string): boolean {
    return this.#deciding.get(site)?.choice === 'remove';
  }

  #do<T extends Task>(site: string, task: T, onApproved?: () => void) {
    return this.run({ configFile: this.configFile, site, task }, this.#stopping.signal, onApproved);
  }

  async #numbers(site: string) {
    const shown = await this.#do(site, { kind: 'show' });
    if (shown === null) throw new ApiError(404, 'SITE_NOT_FOUND', 'This site is not configured any more.');
    if ('obstacle' in shown) throw blockedBy(shown.obstacle);
    return shown;
  }

  async #decide(site: string, decision: Decision): Promise<{ approved: true }> {
    if (this.#deciding.has(site)) {
      throw new ApiError(409, 'OPERATION_DETAILS_BUSY', 'A decision about this site still runs. Try again later.');
    }
    return new Promise((resolve, reject) => {
      const onApproved = (): void => resolve({ approved: true });
      const end = this.#do(site, { kind: 'decide', decision }, onApproved)
        .then((result) => {
          const refusal = refusalOf(result);
          if (refusal !== null)
            reject(refusal); // without effect once the approval was answered
          else onApproved();
        })
        .catch((error: unknown) => {
          console.error(`[operations] site ${site}: the decision about old operations failed: ${reasonOf(error)}`);
          reject(new ApiError(500, 'INTERNAL', 'Unexpected server error; see the admin process output.'));
        })
        .finally(() => this.#deciding.delete(site));
      this.#deciding.set(site, { choice: decision.choice, end });
    });
  }
}
