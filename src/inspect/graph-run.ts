// The phases of one storage graph build, in order: binding, heads and open operations; the release; the graph of the
// asked pages; the comparison; presence; retention. Each phase writes what it learnt through the latch, so an answer
// cut at any moment holds what was known then. A phase that runs out of its own limit does not end the build; only the
// deadline and a client that left do.
import type { BindingSite } from '../sites/binding-records.js';
import { checkUseBinding } from '../sites/binding-use.js';
import type { Channel, SiteReleaseRecord } from '../publish/records.js';
import type { Inspection, InspectStorage } from './boundary.js';
import type { RequestBudget } from './budget.js';
import { ReleaseGraph } from './graph-build.js';
import { diffGraphs, noChange } from './graph-diff.js';
import type { GraphNode } from './graph-model.js';
import type { BuildState } from './graph-state.js';
import type { Lanes, PhaseQueue } from './lanes.js';
import type { Latch } from './lifetimes.js';
import type { IntentsRead } from './local-reads.js';
import { WorkMeter, buildCheck } from './meter.js';
import { type PresenceRun, checkPresence } from './presence.js';
import { RecordMemory } from './record-memory.js';
import { ReleaseContent, contentKey, releaseContentOf } from './release-content.js';
import { type PinnedRefs, type ResolvedRelease, pinRefs, readSiteRelease, resolveRelease } from './release-resolve.js';
import { scanRetention } from './retention-scan.js';
import { type PageSelector, pageSeeds, resolveSelectors, unknownSelectors } from './selectors.js';
import { InspectStop } from './stop.js';

export interface BuildRequest {
  site: BindingSite;
  selectors: readonly PageSelector[];
  channel: Channel;
  at: string | null;
  diff: boolean;
}

/** What the first phase read: with the request, everything an answer depends on. */
export interface Pinned {
  bindingCreatedAt: string;
  refs: PinnedRefs;
  intents: IntentsRead;
}

export interface BuildContext {
  request: BuildRequest;
  budget: RequestBudget;
  lanes: Lanes;
  inspection: Inspection;
  latch: Latch;
  state: BuildState;
  /** Called once the heads are pinned; true ends the build (a kept answer is given instead). */
  pinned(pinned: Pinned): boolean;
}

export class GraphBuild {
  readonly #memory = new RecordMemory();

  constructor(private readonly context: BuildContext) {}

  /** Runs the phases. A stop is an outcome (the state says so); an error it throws fails the answer. */
  async run(): Promise<void> {
    try {
      await this.#phases();
    } catch (error) {
      if (!(error instanceof InspectStop)) throw error;
      this.#write((state) => (state.stoppedBy ??= error.reason));
    }
  }

  async #phases(): Promise<void> {
    const queue = this.context.lanes.queue('records');
    const storage = this.context.inspection.forPhase(queue);
    const pinned = await this.#pin(storage);
    if (this.context.pinned(pinned)) return;
    const contents = await this.#graph(storage, queue, pinned.refs);
    if (contents === null) return;
    const checked = await this.#presence();
    await this.#retention(pinned.intents, contents);
    await checked.all; // checks already sent when their phase stopped may still answer before the deadline
  }

  #write(write: (state: BuildState) => void): void {
    this.context.latch.write(() => write(this.context.state));
  }

  async #pin(storage: InspectStorage): Promise<Pinned> {
    const { site, channel } = this.context.request;
    const binding = await checkUseBinding(storage.bindingReads, site);
    const refs = await pinRefs(storage, this.#memory, channel);
    return { bindingCreatedAt: binding.store!.created_at, refs, intents: storage.openIntents() };
  }

  /** The graph and the comparison; the content releases read for them. Null: there is no graph to check. */
  async #graph(storage: InspectStorage, queue: PhaseQueue, refs: PinnedRefs): Promise<ReleaseContent[] | null> {
    const { request, budget } = this.context;
    const { channel, at } = request;
    const resolved = await resolveRelease({
      site: request.site.id,
      channel,
      at,
      refs,
      storage,
      memory: this.#memory,
      budget,
    });
    this.#write((state) => {
      state.release = resolved.release;
      state.membership = resolved.release.membership;
      state.history = resolved.history;
      state.stoppedBy = resolved.stoppedBy;
      state.selectors = unknownSelectors(request.selectors);
    });
    if (resolved.record === null) return null;
    const selected = await this.#content(storage, resolved.record);
    if (!(selected instanceof ReleaseContent)) return this.#broken(selected);
    const base = request.diff ? await this.#base(storage, resolved, selected) : null;
    await this.#expand(queue, selected, base);
    return base === null || base === selected ? [selected] : [selected, base];
  }

  #broken(node: GraphNode): null {
    this.#write((state) => (state.broken = node));
    return null;
  }

  async #content(storage: InspectStorage, record: SiteReleaseRecord): Promise<ReleaseContent | GraphNode> {
    const { channel } = this.context.request;
    return releaseContentOf(channel, await storage.contentRelease(channel, record.content_release));
  }

  /** The content of the release before; `selected` itself when they share it; null: there is none to compare with. */
  async #base(
    storage: InspectStorage,
    resolved: ResolvedRelease,
    selected: ReleaseContent,
  ): Promise<ReleaseContent | null> {
    const { site, channel } = this.context.request;
    const parent = resolved.record!.parent;
    this.#write((state) => (state.diff = { state: 'unavailable', base: parent, value: noChange() }));
    if (parent === null) return null;
    const record = await readSiteRelease({ site: site.id, channel, storage, memory: this.#memory }, parent);
    if (record === null) return null;
    if (contentKey(channel, record.content_release) === selected.key) return selected;
    const content = await this.#content(storage, record);
    return content instanceof ReleaseContent ? content : null;
  }

  #newGraph(release: ReleaseContent, queue: PhaseQueue): ReleaseGraph {
    const { budget, lanes } = this.context;
    const meter = new WorkMeter({ every: budget.limits.sinkYieldEvery, check: buildCheck(lanes, budget, queue) });
    return new ReleaseGraph(release, meter, budget);
  }

  async #expand(queue: PhaseQueue, selected: ReleaseContent, base: ReleaseContent | null): Promise<void> {
    const other = base === selected ? null : base;
    const { selectors, ids } = resolveSelectors(this.context.request.selectors, selected, other);
    const graph = this.#newGraph(selected, queue);
    this.#write((state) => Object.assign(state, { selectors, graph }));
    await graph.expand(pageSeeds(ids, selected, other));
    if (base === null) return;
    if (other === null) return this.#write((state) => (state.diff.state = 'complete'));
    const before = this.#newGraph(other, queue);
    this.#write((state) => (state.diff.state = 'incomplete'));
    if (graph.complete) await before.expand(pageSeeds(ids, other, selected));
    const value = diffGraphs(before, graph);
    if (value !== null) this.#write((state) => (state.diff = { ...state.diff, state: 'complete', value }));
  }

  /** Runs the presence phase; `all` settles once every check it sent has answered. */
  async #presence(): Promise<PresenceRun> {
    const { budget, lanes, inspection, latch, state } = this.context;
    const queue = lanes.queue('presence', { deadline: budget.phaseDeadline(budget.limits.presenceShare) });
    this.#write((after) => (after.presence = queue));
    const context = { storage: inspection.forPhase(queue), latch, signal: lanes.signal };
    const run = checkPresence(state.graph!.nodes.values(), context);
    await Promise.race([run.all, queue.whenStopped()]);
    return run;
  }

  async #retention(intents: IntentsRead, parsed: readonly ReleaseContent[]): Promise<void> {
    const { budget, lanes, inspection, latch, state } = this.context;
    const queue = lanes.queue('retention');
    this.#write((after) => (after.retention.queue = queue));
    await scanRetention({
      records: this.#memory.over(inspection.forPhase(queue).records),
      nodes: state.graph!.nodes,
      intents,
      parsed,
      meter: new WorkMeter({ every: budget.limits.scanYieldEvery, check: buildCheck(lanes, budget, queue) }),
      latch,
      reasonLimit: budget.limits.reasons,
      progress: state.retention.progress,
    });
    this.#write((after) => (after.retention.done = true));
  }
}
