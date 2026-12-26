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
import { type Disclosure, publicAnswer, requireRoom } from './public-answer.js';
import { drawnItems, newState } from './graph-state.js';
import { type AskItems, type ItemsNow, UNREAD, askItemsNow, itemIdsOf, withItemsNow } from './items-now.js';
import { Lanes } from './lanes.js';
import { InspectSlots, Latch, type Slot, answerWithin } from './lifetimes.js';
import type { InspectLimits } from './limits.js';
import type { StopReason } from './stop.js';

export interface StorageGraphRequest extends BuildRequest {
  limits: InspectLimits;
  /** Read again even when a recent answer is kept. */
  refresh: boolean;
  /** Hides what the site keeps private, in every answer. */
  disclosure: Disclosure;
  /** What the catalog says of the items shown, for this caller; absent: it is not asked. */
  itemsNow?: AskItems | undefined;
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

/**
 * Everything the answer depends on, beside time. Null when part of it could not be observed: then no kept answer can
 * be shown to fit, and this one is not kept.
 */
function cacheKey(request: StorageGraphRequest, { bindingCreatedAt, refs, intents }: Pinned): string | null {
  const { site, channel, at, selectors, diff, limits } = request;
  if (refs.live.status === 'unreadable' || refs.preview.status === 'unreadable') return null;
  if (intents.status === 'incomplete') return null;
  const open = intents.status === 'unknown' ? null : intents.intents.map((i) => [i.operation_id, i.state]);
  const storage = [site.id, site.storageTarget, bindingCreatedAt];
  return JSON.stringify([storage, channel, at, refs, open, selectors, diff, limits]);
}

/** What a request answers with: the whole answer, as read. */
interface Read {
  answer: StorageGraph;
  /** What its items are now, for this request alone. */
  now: ItemsNow;
  /** It was kept from an earlier request. */
  kept: boolean;
  /** The build ended by itself. */
  ended: boolean;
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
    requireRoom(budget.limits.outputBytes, request.selectors);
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
    const [latch, state] = [new Latch(), newState(request.diff, request.selectors)];
    let key: string | null = null;
    let kept: StorageGraph | null = null;
    const pinned = (heads: Pinned): boolean => {
      key = cacheKey(request, heads);
      kept = request.refresh || key === null ? null : this.#cache.get(key);
      return kept !== null;
    };
    const project = (stoppedBy: StopReason | null): StorageGraph => {
      const observedAt = new Date().toISOString();
      const input = { site: request.site.id, channel: request.channel, state, budget, stoppedBy, observedAt };
      return kept ?? projectGraph(input);
    };
    let now = UNREAD;
    const run = async (): Promise<void> => {
      await new GraphBuild({ request, budget, lanes, inspection, latch, state, pinned }).run();
      const asking = { ask: request.itemsNow, inspection, lanes, budget };
      const said = await askItemsNow(kept === null ? drawnItems(state) : itemIdsOf(kept), asking);
      latch.write(() => void (now = said));
    };
    const snapshot = (stoppedBy: StopReason | null): Read => {
      return { answer: project(stoppedBy), now, kept: kept !== null, ended: kept === null && stoppedBy === null };
    };
    const build = run();
    const read = await answerWithin({ build, lanes, latch, slot, clock: this.#clock, snapshot });
    if (read.ended && key !== null && isCacheable(read.answer, budget.usable)) this.#cache.set(key, read.answer);
    return this.#given(request, budget, read);
  }

  #given({ disclosure }: StorageGraphRequest, budget: RequestBudget, { answer, now, kept }: Read): StorageGraph {
    const rules = { disclosure, outputBytes: budget.limits.outputBytes };
    return publicAnswer(withItemsNow(answer, now), kept ? { ...rules, kept: usedOf(budget) } : rules);
  }
}
