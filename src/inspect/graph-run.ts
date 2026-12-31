// The phases of one storage graph build, in order: binding, heads and open operations; the release; the graph of the
// asked pages; the comparison (graph-compare.ts); presence; retention. Each phase writes what it learnt through the
// latch, so an answer cut at any moment holds what was known then. A phase that runs out of its own limit does not
// end the build; only the deadline and a client that left do.
import type { BindingSite } from '../sites/binding-records.js';
import { checkUseBinding } from '../sites/binding-use.js';
import type { Channel } from '../publish/records.js';
import type { Inspection, InspectStorage } from './boundary.js';
import type { RequestBudget } from './budget.js';
import { ReleaseGraph } from './graph-build.js';
import { compareWithBefore } from './graph-compare.js';
import type { BuildState } from './graph-state.js';
import type { Lanes, PhaseQueue } from './lanes.js';
import type { Latch } from './lifetimes.js';
import type { IntentsRead } from './local-reads.js';
import { WorkMeter, buildCheck } from './meter.js';
import { type PresenceRun, checkPresence } from './presence.js';
import { RecordMemory } from './record-memory.js';
import { ReleaseContent, releaseContentOf } from './release-content.js';
import { type PinnedRefs, type ResolvedRelease, pinRefs, resolveRelease } from './release-resolve.js';
import { scanRetention } from './retention-scan.js';
import { type PageSelector, Selection } from './selectors.js';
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

  async #release(storage: InspectStorage, refs: PinnedRefs): Promise<ResolvedRelease> {
    const { request, budget } = this.context;
    const { channel, at } = request;
    const resolving = { site: request.site.id, channel, at, refs, storage, memory: this.#memory, budget };
    const resolved = await resolveRelease(resolving);
    this.#write((state) => {
      state.release = resolved.release;
      state.membership = resolved.release.membership;
      state.history = resolved.history;
      state.stoppedBy = resolved.stoppedBy;
    });
    return resolved;
  }

  /** The graph and the comparison; the content releases read for them. Null: there is no graph to check. */
  async #graph(storage: InspectStorage, queue: PhaseQueue, refs: PinnedRefs): Promise<ReleaseContent[] | null> {
    const { channel, diff } = this.context.request;
    const resolved = await this.#release(storage, refs);
    if (resolved.record === null) return null;
    const read = await storage.contentRelease(channel, resolved.record.content_release);
    const selected = releaseContentOf(channel, read, () => this.context.budget.unusable());
    if (!(selected instanceof ReleaseContent)) {
      this.#write((state) => (state.broken = selected));
      return null;
    }
    const graph = this.#newGraph(selected, queue);
    const { parent } = resolved.record;
    const selection = new Selection(this.context.request.selectors, selected, diff && parent !== null);
    await this.#draw(graph, selection);
    await graph.redirects(storage, resolved.record.redirects);
    const base = diff ? await this.#compare(graph, selection, parent, resolved.record.redirects) : null;
    return base === null || base === selected ? [selected] : [selected, base];
  }

  /** Draws the pages the selected release has, before anything optional is read. */
  async #draw(graph: ReleaseGraph, selection: Selection): Promise<void> {
    this.#write((state) => (state.graph = graph));
    if (selection.unreadableHere) graph.markUnreadable();
    const seeds = await selection.seeds(graph);
    this.#write((state) => (state.selectors = selection.selectors));
    if (seeds !== null) await graph.expand(seeds);
  }

  #compare(
    graph: ReleaseGraph,
    selection: Selection,
    parent: string | null,
    redirects: unknown,
  ): Promise<ReleaseContent | null> {
    const { request, budget, lanes, inspection } = this.context;
    const queue = lanes.queue('comparison', { deadline: budget.phaseDeadline(budget.limits.comparisonShare) });
    return compareWithBefore({
      site: request.site.id,
      channel: request.channel,
      parent,
      redirects,
      storage: inspection.forPhase(queue),
      memory: this.#memory,
      queue,
      graph,
      selection,
      newGraph: (release) => this.#newGraph(release, queue),
      onUnusable: () => budget.unusable(),
      write: (write) => this.#write(write),
    });
  }

  #newGraph(release: ReleaseContent, queue: PhaseQueue): ReleaseGraph {
    const { budget, lanes } = this.context;
    const meter = new WorkMeter({ every: budget.limits.sinkYieldEvery, check: buildCheck(lanes, budget, queue) });
    return new ReleaseGraph(release, meter, budget);
  }

  /** Runs the presence phase; `all` settles once every check it sent has answered. */
  async #presence(): Promise<PresenceRun> {
    const { budget, lanes, inspection, latch, state } = this.context;
    const queue = lanes.queue('presence', { deadline: budget.phaseDeadline(budget.limits.presenceShare) });
    this.#write((after) => (after.presence = queue));
    const onUnusable = () => budget.unusable();
    const context = { storage: inspection.forPhase(queue), latch, signal: lanes.signal, onUnusable };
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
      onUnusable: () => budget.unusable(),
    });
    this.#write((after) => (after.retention.done = true));
  }
}
