// The storage graph of up to a few pages of one site: what they use in storage, whether it is there, and why it is
// kept. Read-only, metadata only. One request, one budget (limits.ts), one build per site at a time; the answer comes
// at the deadline at the latest, and says what was not done.
import type { ReadPrimitives } from './tracked-store.js';
import { openInspection } from './boundary.js';
import { RequestBudget } from './budget.js';
import { type InspectClock, systemClock } from './clock.js';
import { GraphCache, isCacheable } from './graph-cache.js';
import type { StorageGraph } from './graph-json.js';
import { projectGraph, usedOf } from './graph-project.js';
import { type BuildRequest, GraphBuild, type Pinned } from './graph-run.js';
import { newState } from './graph-state.js';
import { Lanes } from './lanes.js';
import { InspectSlots, Latch, type Slot, answerWithin } from './lifetimes.js';
import type { InspectLimits } from './limits.js';
import type { StopReason } from './stop.js';

export interface StorageGraphRequest extends BuildRequest {
  limits: InspectLimits;
  /** Read again even when a recent answer is kept. */
  refresh: boolean;
  /** The client's: its abort ends the build. */
  signal?: AbortSignal | undefined;
}

/** What the requests of one process share, and what a test replaces. */
export interface InspectorOptions {
  clock?: InspectClock;
  slots?: InspectSlots;
  cache?: GraphCache;
  /** A store to read instead of the site's configured one. */
  storeOf?: (siteId: string) => ReadPrimitives | undefined;
}

/** Everything the answer depends on, beside time. */
function cacheKey(request: StorageGraphRequest, pinned: Pinned): string {
  const { site, channel, at, selectors, diff, limits } = request;
  const { refs, intents } = pinned;
  const open = intents.status === 'unknown' ? null : intents.intents.map((i) => [i.operation_id, i.state]);
  const storage = [site.id, site.storageTarget, pinned.bindingCreatedAt];
  return JSON.stringify([storage, channel, at, refs, intents.status, open, selectors, diff, limits]);
}

export class StorageInspector {
  readonly #clock: InspectClock;
  readonly #slots: InspectSlots;
  readonly #cache: GraphCache;
  readonly #storeOf: NonNullable<InspectorOptions['storeOf']>;

  constructor(options: InspectorOptions = {}) {
    this.#clock = options.clock ?? systemClock;
    this.#slots = options.slots ?? new InspectSlots();
    this.#cache = options.cache ?? new GraphCache({ clock: this.#clock });
    this.#storeOf = options.storeOf ?? (() => undefined);
  }

  /** The graph, complete or as far as the budget went. Throws InspectError and the binding errors. */
  async graph(request: StorageGraphRequest): Promise<StorageGraph> {
    const budget = new RequestBudget(request.limits, this.#clock);
    const slot = this.#slots.acquire(request.site.id);
    const { concurrency } = budget.limits;
    const signal = request.signal === undefined ? {} : { signal: request.signal };
    const lanes = new Lanes({ concurrency, clock: this.#clock, deadline: budget.deadline, ...signal });
    try {
      return await this.#answer(request, budget, lanes, slot);
    } catch (error) {
      if (!lanes.closed) {
        lanes.close(); // the store could not be opened: no call was made
        slot.release();
      }
      throw error;
    }
  }

  async #answer(request: StorageGraphRequest, budget: RequestBudget, lanes: Lanes, slot: Slot): Promise<StorageGraph> {
    const store = this.#storeOf(request.site.id);
    const inspection = openInspection({ site: request.site, budget, ...(store === undefined ? {} : { store }) });
    void lanes.drained().then(() => inspection.close());
    const [latch, state] = [new Latch(), newState(request.diff)];
    let key: string | null = null;
    let kept: StorageGraph | null = null;
    const pinned = (heads: Pinned): boolean => {
      key = cacheKey(request, heads);
      kept = request.refresh ? null : this.#cache.get(key);
      return kept !== null;
    };
    const build = new GraphBuild({ request, budget, lanes, inspection, latch, state, pinned }).run();
    const observedAt = () => new Date().toISOString();
    const snapshot = (stoppedBy: StopReason | null): { answer: StorageGraph; ended: boolean } => {
      const { site, channel } = request;
      const input = { site: site.id, channel, state, budget, stoppedBy, observedAt: observedAt() };
      const answer = kept === null ? projectGraph(input) : { ...kept, cached: true, request: { used: usedOf(budget) } };
      return { answer, ended: stoppedBy === null && kept === null };
    };
    const { answer, ended } = await answerWithin({ build, lanes, latch, slot, clock: this.#clock, snapshot });
    if (ended && key !== null && isCacheable(answer)) this.#cache.set(key, answer);
    return answer;
  }
}
