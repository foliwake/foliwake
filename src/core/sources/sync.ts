// The work of `sources.sync`: the coordinator's sync of one source or all of
// them, as the CLI ran it, with the operation's link to each attempt, its claim
// checked before each selection, cancellation and progress.
import { siteBlobLookup } from '../../files/site-blobs.js';
import { liveSiteBlocksReader, readMigrationSiteBlocks } from '../../operations/site-content.js';
import { syncReaders } from '../../operations/sync-readers.js';
import { siteHostsOf } from '../../sites/site-hosts.js';
import { dataSyncOptions } from '../../sites/file-settings.js';
import { assetSyncOptions } from '../../catalog/index.js';
import { collectionSyncOptions } from '../../collections/sync-options.js';
import type { CodeReleaseId } from '../../publish/records.js';
import type { SyncResult } from '../../sources/coordinator.js';
import type { SourceConfig } from '../../sources/config.js';
import { loadRegistry } from '../../sources/registry.js';
import { findSource } from '../../sources/snapshots.js';
import { skippedSync } from '../../sources/sync-skipped.js';
import { phase } from '../../observability/timings.js';
import type { CredentialedSite } from '../../sites/config.js';
import { engineError } from '../operations/engine-errors.js';
import { credentialedSite } from '../sites/settings.js';
import type { Handler, WorkContext } from '../operations/executor.js';
import type { Step } from '../operations/schemas.js';
import type { Outcome } from '../operations/table.js';
import { type Scrub, scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import type { Problem } from '../../shared/problems.js';
import { syncProblems } from '../../sources/sync-problems.js';
import { type SyncResultCore, syncInput, syncResultSchema } from './sync-schema.js';
import { credentialsOfRuntime } from '../credentials/uses.js';
import { scopedItems } from './sync-scope.js';

const PROGRESS_EVERY_MS = 500;

// A problem's file and page are source-relative names the author sees, kept; its texts are scrubbed.
const safeProblem = (problem: Problem, scrubMessage: Scrub): Problem => ({
  ...problem,
  message: scrubMessage(problem.message),
  hint: problem.hint === null ? null : scrubMessage(problem.hint),
  details: problem.details === null ? null : scrubMessage(problem.details),
});

function safeResult(result: SyncResult, scrub: Scrub, source: SourceConfig | undefined): unknown {
  const scrubMessage = messageScrub(scrub);
  const text = (value: string | null): string | null => (value === null ? null : scrub(value));
  const notes = (result.acquisition?.notes ?? []).map((note) => ({ ...note, message: scrubMessage(note.message) }));
  return {
    ...result,
    message: scrubMessage(result.message),
    revision: text(result.revision),
    binding: text(result.binding),
    items: result.items.map((item) => ({ ...item, revision: text(item.revision) })),
    diagnostics: result.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      message: scrubMessage(diagnostic.message),
      fix: diagnostic.fix === null ? null : scrubMessage(diagnostic.fix),
    })),
    problems: syncProblems(result.diagnostics, source ?? { id: result.source }).map((problem) =>
      safeProblem(problem, scrubMessage),
    ),
    ...(result.acquisition ? { acquisition: { ...result.acquisition, notes } } : {}),
  };
}

// Ordinary sync: live code. A migration's code: read once, before any job.
async function siteBlocksFor(config: CredentialedSite, validationCode: string | undefined) {
  if (validationCode === undefined) return liveSiteBlocksReader(config);
  const { openStore } = await import('../../store/index.js');
  const plugins = config.sources.map((source) => source.plugin);
  const collections = { collections: config.collections === true };
  const target = await readMigrationSiteBlocks(openStore(config.store), validationCode, plugins, collections);
  return async () => target;
}

/** What the coordinator gets for an operation's sync of the site's sources (also authors.previewPage's). */
export async function coordinatorOptions(work: WorkContext, config: CredentialedSite, validationCode?: string) {
  const registry = await phase('plugins.load', () => loadRegistry());
  // The settings are read again right before a selection: a job accepted under older ones does not select.
  const currentConfigDigest = async (sourceId: string) => {
    const fresh = await work.runtime.freshSiteSettings(work.site.id);
    return fresh?.sources.find((source) => source.id === sourceId)?.configDigest ?? null;
  };
  return {
    registry,
    currentConfigDigest,
    ...syncReaders(config, await siteBlocksFor(config, validationCode)),
    siteHosts: siteHostsOf(config),
    ...dataSyncOptions(config.data),
    ...(config.data ? { pointerBlobs: siteBlobLookup(config) } : {}),
    // A migration's sync also reads the tables its prepared code names, as waiting code's (§5.5).
    ...collectionSyncOptions(config, (validationCode as CodeReleaseId | undefined) ?? null),
    ...assetSyncOptions(config),
    waitForRunning: true, // one sync of a source at a time
    signal: work.signal,
    credentials: credentialsOfRuntime(work.runtime),
  };
}

type StepState = Step['state'];

const stepOf = (one: SyncResult): StepState => (one.status === 'skipped' ? 'skipped' : one.accepted ? 'succeeded' : one.status === 'cancelled' ? 'cancelled' : 'failed');

function outcomeOf(results: readonly SyncResult[], steps: Step[], scrub: Scrub, sources: readonly SourceConfig[]): Outcome {
  const result: SyncResultCore = syncResultSchema.parse({ results: results.map((one) => safeResult(one, scrub, sources.find((source) => source.id === one.source))) });
  const failed = results.find((one) => !one.accepted && one.status !== 'skipped' && one.status !== 'cancelled');
  if (failed) return { state: 'failed', result, steps, error: engineError(failed.code ?? 'SOURCE_SYNC_FAILED', 'A content source did not accept the new changes; its result says why.') };
  // Cancelled: the source that saw it and those after it did not run; their steps say cancelled, never
  // skipped, which is only for a disabled source.
  const stopped = steps.some((step) => step.state === 'pending' || step.state === 'cancelled');
  const final = steps.map((step) => (step.state === 'pending' ? { ...step, state: 'cancelled' as const } : step));
  return stopped ? { state: 'cancelled', result, steps: final } : { state: 'succeeded', result, steps: final };
}

/**
 * The sources in the order they run; disabled ones of an all-source sync are skipped. The list is
 * stored as the operation's steps before the first one starts, so recovery knows what never started.
 * One source at a time: each is cancellable until its selection boundary, the next again from its start.
 */
export const syncHandler: Handler = async (work) => {
  const input = syncInput.parse(work.input);
  const config = await credentialedSite(work.runtime, work.site.id);
  const { syncSource } = await import('../../sources/coordinator.js');
  const sources = 'source' in input.target ? [findSource(config, input.target.source)] : config.sources;
  // A scoped sync reads the named items of the sources that have them; the others are not synced.
  const scoped = input.scope ? await scopedItems(config, sources.filter((source) => 'source' in input.target || source.enabled), input.scope, 'source' in input.target) : null;
  const runs = (source: SourceConfig): boolean => ('source' in input.target || source.enabled) && (scoped === null || scoped.has(source.id));
  const steps: Step[] = sources.map((source) => ({ name: `sync ${source.id}`, state: runs(source) ? 'pending' : 'skipped' }));
  work.steps(steps);
  const options = {
    ...(await coordinatorOptions(work, config, input.validationCode)),
    incremental: input.full !== true,
    linkAttempt: work.linkAttempt,
    beforeSelection: work.commitBoundary,
  };
  const results: SyncResult[] = [];
  for (const [index, source] of sources.entries()) {
    if (!runs(source)) {
      results.push(await skippedSync(config, source));
      continue;
    }
    if (work.signal.aborted) break; // cancelled: the sources after it do not start
    let reported = 0;
    work.cancellable(true);
    steps[index] = { ...steps[index], state: 'running' };
    work.steps(steps);
    const scope = scoped?.get(source.id);
    const one = await syncSource(config, source.id, { ...options, ...(scope ? { scope: { kind: 'items' as const, nativeIds: scope } } : {}), onProgress: ({ done, total }) => {
      if (done !== total && Date.now() - reported < PROGRESS_EVERY_MS) return;
      reported = Date.now();
      work.stage(`${source.id}: reading ${done} of ${total}`);
    } });
    results.push(one);
    steps[index] = { ...steps[index], state: stepOf(one) };
    work.steps(steps);
    if (one.status === 'cancelled') break;
  }
  return { outcome: outcomeOf(results, steps, scrubberFor(work.site.privateValues), config.sources) };
};
